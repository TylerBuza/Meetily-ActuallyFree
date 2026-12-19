//! Meeting Detection.
//!
//! Windows prompts on attributed microphone use; other platforms
//! retain process-only prompts. Detection observes metadata, not meeting audio.
//!
//! Everything is user-configurable and persisted install-locally in
//! `meeting_detection.json`: the poll interval, the list of app keywords to
//! watch, and an "ignored apps" list to suppress false positives.

#[cfg(windows)]
mod windows;

use serde::{Deserialize, Serialize};
use std::sync::OnceLock;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Runtime};
use tokio::sync::watch;

/// One monitor owns the call across settings edits. A watch update wakes a
/// sleeping poll and invalidates an in-flight scan without starting another.
static MONITOR: OnceLock<watch::Sender<MonitorSettings>> = OnceLock::new();

#[derive(Clone)]
struct MonitorSettings {
    settings: MeetingDetectionSettings,
    listening: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MeetingDetectionSettings {
    /// Master on/off switch.
    pub enabled: bool,
    /// How often to scan the process list, in seconds.
    pub interval_secs: u64,
    /// Process-name keywords that indicate a meeting app (matched
    /// case-insensitively at the start of an executable name token).
    pub meeting_apps: Vec<String>,
    /// Process-name keywords to always ignore (suppress false positives).
    pub ignored_apps: Vec<String>,
    /// Also raise a native OS notification (handled on the frontend) in
    /// addition to the in-app prompt.
    pub notify: bool,
}

impl Default for MeetingDetectionSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            interval_secs: 15,
            meeting_apps: default_meeting_apps(),
            ignored_apps: Vec::new(),
            notify: true,
        }
    }
}

/// Default keyword list. Deliberately excludes bare "meet" to avoid matching
/// this app's own process ("meetily") and unrelated software.
fn default_meeting_apps() -> Vec<String> {
    [
        "zoom",
        "teams",
        "msteams",
        "slack",
        "webex",
        "gotomeeting",
        "bluejeans",
        "chime",
        "skype",
        "ringcentral",
        "whereby",
        "jitsi",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

/// Map a matched keyword to a friendly display name for the notification.
fn friendly_name(keyword: &str) -> String {
    match keyword {
        "zoom" => "Zoom",
        "teams" | "msteams" => "Microsoft Teams",
        "slack" => "Slack",
        "webex" => "Webex",
        "gotomeeting" => "GoToMeeting",
        "bluejeans" => "BlueJeans",
        "chime" => "Amazon Chime",
        "skype" => "Skype",
        "ringcentral" => "RingCentral",
        "whereby" => "Whereby",
        "jitsi" => "Jitsi",
        other => other,
    }
    .to_string()
}

fn config_path() -> std::path::PathBuf {
    crate::paths::install_data_root().join("meeting_detection.json")
}

fn load_settings_from_disk() -> MeetingDetectionSettings {
    let path = config_path();
    if let Ok(bytes) = std::fs::read(&path) {
        if let Ok(mut settings) = serde_json::from_slice::<MeetingDetectionSettings>(&bytes) {
            sanitize_settings(&mut settings);
            return settings;
        }
    }
    MeetingDetectionSettings::default()
}

/// Drop keywords we no longer detect from a loaded config. Discord was removed
/// from the default list, but existing installs may still have it persisted in
/// `meeting_detection.json`; strip it here so it isn't detected anymore.
fn sanitize_settings(settings: &mut MeetingDetectionSettings) {
    settings
        .meeting_apps
        .retain(|k| k.trim().to_lowercase() != "discord");
}

fn save_settings_to_disk(settings: &MeetingDetectionSettings) -> Result<(), String> {
    let path = config_path();
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let json = serde_json::to_vec_pretty(settings).map_err(|e| e.to_string())?;
    std::fs::write(&path, json).map_err(|e| e.to_string())
}

/// Payload emitted when a meeting app is detected.
#[derive(Clone, Serialize)]
struct MeetingDetectedPayload {
    /// Friendly app name, e.g. "Zoom".
    app: String,
    /// Raw process name that matched, e.g. "zoom.exe".
    process: String,
    /// Whether the user asked for a native notification too.
    notify: bool,
    /// Only an attributed live Windows capture session can authorize automation.
    active_media: bool,
}

#[derive(Clone, Serialize)]
struct MeetingEndedPayload {
    app: String,
    process: String,
}

/// True for our own process — never treat Meetily as a "meeting app".
fn is_self_process(name: &str) -> bool {
    name.to_lowercase().contains("meetily")
}

#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
struct Detection {
    app: String,
    process: String,
    /// Windows only: PID and process start time (Unix seconds). Keep this local;
    /// the WebView still keys recording ownership by executable name.
    owner: Option<(u32, u64)>,
}

impl Detection {
    fn payload(self, notify: bool) -> MeetingDetectedPayload {
        MeetingDetectedPayload {
            app: self.app,
            process: self.process,
            notify,
            active_media: self.owner.is_some(),
        }
    }
}

#[derive(Debug, PartialEq)]
enum Scan {
    Present(Detection),
    Absent,
    Unavailable,
}

fn scan_for_meeting_app(settings: &MeetingDetectionSettings, current: Option<&Detection>) -> Scan {
    let mut sys = sysinfo::System::new();
    if sys.refresh_processes_specifics(
        sysinfo::ProcessesToUpdate::All,
        true,
        sysinfo::ProcessRefreshKind::new(),
    ) == 0
    {
        return Scan::Unavailable;
    }

    #[cfg(windows)]
    let scan = windows::detect(&sys, settings, current);
    #[cfg(not(windows))]
    let scan = process_prompt(
        settings,
        current,
        sys.processes()
            .values()
            .map(|p| p.name().to_string_lossy().to_lowercase()),
    );
    scan
}

#[cfg(any(not(windows), test))]
fn process_prompt(
    settings: &MeetingDetectionSettings,
    current: Option<&Detection>,
    processes: impl Iterator<Item = String>,
) -> Scan {
    // sysinfo iteration order changes between scans. Prefer the previous app
    // while it is open so two simultaneous clients don't alternate prompts.
    processes
        .filter(|name| !ignored(settings, name))
        .filter_map(|process| {
            Some(Detection {
                app: meeting_name(settings, |kw| process_matches_keyword(&process, kw))?,
                process,
                owner: None,
            })
        })
        .min_by(|a, b| (Some(a) != current, a).cmp(&(Some(b) != current, b)))
        .map_or(Scan::Absent, Scan::Present)
}

fn ignored(settings: &MeetingDetectionSettings, name: &str) -> bool {
    name.is_empty()
        || is_self_process(name)
        || settings.ignored_apps.iter().any(|value| {
            let keyword = value.trim().to_lowercase();
            !keyword.is_empty() && name.contains(&keyword)
        })
}

fn meeting_name(
    settings: &MeetingDetectionSettings,
    matches: impl Fn(&str) -> bool,
) -> Option<String> {
    settings.meeting_apps.iter().find_map(|word| {
        let kw = word.trim().to_lowercase();
        (!kw.is_empty() && matches(&kw)).then(|| friendly_name(&kw))
    })
}

/// Does a process name match a meeting-app keyword?
///
/// We deliberately do NOT use a raw substring test. Naive `contains("teams")`
/// famously matches `steamservice.exe` (Steam) — `s[teams]ervice` — and reports
/// a phantom "Microsoft Teams meeting." Instead we split the process name into
/// alphanumeric tokens (so `.`, `-`, `_`, and spaces are boundaries)
/// and require a *token* to start with the keyword. This keeps forgiving
/// matches that should work — `ms-teams.exe` -> ["ms","teams"], `webexmta.exe`
/// -> ["webexmta"] — while rejecting keywords buried mid-word like the Steam
/// service.
fn process_matches_keyword(process_name: &str, keyword: &str) -> bool {
    process_name
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|token| !token.is_empty() && token.starts_with(keyword))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn never_treats_meetily_as_a_meeting() {
        assert!(is_self_process("meetily.exe"));
        assert!(is_self_process("Meetily - Actually Free.exe"));
        assert!(!is_self_process("ms-teams.exe"));
    }

    #[test]
    fn matches_real_meeting_apps() {
        assert!(process_matches_keyword("teams.exe", "teams"));
        assert!(process_matches_keyword("ms-teams.exe", "teams"));
        assert!(process_matches_keyword("msteams.exe", "msteams"));
        assert!(process_matches_keyword("zoom.exe", "zoom"));
        assert!(process_matches_keyword("webexmta.exe", "webex"));
        assert!(process_matches_keyword("slack.exe", "slack"));
    }

    #[test]
    fn rejects_mid_word_false_positives() {
        // The reported bug: Steam's service is not a Teams meeting.
        assert!(!process_matches_keyword("steamservice.exe", "teams"));
        assert!(!process_matches_keyword("steam.exe", "teams"));
        assert!(!process_matches_keyword("steamwebhelper.exe", "teams"));
    }

    #[test]
    fn one_prompt_per_call_and_one_end_after_continuous_absence() {
        let t = Instant::now();
        let after = |s| t + Duration::from_secs(s);
        let teams = Detection {
            app: "Microsoft Teams".into(),
            process: "ms-teams.exe".into(),
            owner: Some((42, 100)),
        };
        let mut tracker = CallTracker::default();
        let active = || Scan::Present(teams.clone());
        let prompt = || Some(CallEvent::Detected(teams.clone()));
        assert_eq!(tracker.observe(Scan::Absent, t), None);
        assert_eq!(tracker.observe(Scan::Unavailable, after(2)), None);
        assert_eq!(tracker.observe(active(), after(5)), prompt());
        assert_eq!(tracker.observe(Scan::Absent, after(10)), None);
        assert_eq!(tracker.observe(active(), after(30)), None);
        assert_eq!(tracker.observe(Scan::Absent, after(40)), None);
        assert_eq!(tracker.observe(Scan::Unavailable, after(85)), None);
        assert_eq!(tracker.observe(Scan::Absent, after(120)), None);
        assert_eq!(tracker.observe(Scan::Absent, after(164)), None);
        assert_eq!(
            tracker.observe(Scan::Absent, after(165)),
            Some(CallEvent::Ended(teams.clone()))
        );
        assert_eq!(tracker.observe(Scan::Absent, after(170)), None);
        assert_eq!(tracker.observe(active(), after(175)), prompt());
    }

    #[test]
    fn macos_and_linux_process_prompts_are_stable_and_never_authorize_automation() {
        let settings = MeetingDetectionSettings {
            ignored_apps: vec![" Slack ".into()],
            ..Default::default()
        };
        let scan = |names: &[&str], current| {
            process_prompt(&settings, current, names.iter().map(|s| s.to_lowercase()))
        };
        assert_eq!(scan(&["Meetily", "Slack", "Steam"], None), Scan::Absent);
        let Scan::Present(zoom) = scan(&["zoom.us"], None) else {
            panic!()
        };
        for names in [
            ["Microsoft Teams", "zoom.us"],
            ["zoom.us", "Microsoft Teams"],
        ] {
            assert_eq!(scan(&names, Some(&zoom)), Scan::Present(zoom.clone()));
        }
        assert!(!zoom.payload(true).active_media);
    }

    #[test]
    fn only_the_existing_event_fields_leave_the_detector() {
        let zoom = Detection {
            app: "Zoom".into(),
            process: "zoom.exe".into(),
            owner: Some((99, 101)),
        };
        assert_eq!(
            serde_json::to_value(zoom.payload(false)).unwrap(),
            serde_json::json!({"app":"Zoom","process":"zoom.exe","notify":false,"active_media":true})
        );
    }

    #[test]
    fn stale_scans_and_failed_delivery_do_not_consume_or_repeat_a_prompt() {
        let (sender, mut updates) = watch::channel(MonitorSettings {
            settings: MeetingDetectionSettings {
                enabled: true,
                ..Default::default()
            },
            listening: true,
        });
        let mut tracker = CallTracker::default();
        let zoom = Detection {
            app: "Zoom".into(),
            process: "zoom.exe".into(),
            owner: Some((99, 101)),
        };
        let scan = || Scan::Present(zoom.clone());
        let now = Instant::now();
        sender.send_modify(|s| s.settings.ignored_apps.push("zoom".into()));
        assert!(!tracker.publish(&updates, scan(), now, |_| panic!("obsolete scan")));
        sender.send_modify(|s| s.settings.ignored_apps.clear());
        updates.borrow_and_update();
        assert!(!tracker.publish(&updates, scan(), now, |_| false));
        assert!(tracker.alerted.is_none());
        assert!(tracker.publish(&updates, scan(), now, |event| {
            event == CallEvent::Detected(zoom.clone())
        }));
        sender.send_modify(|s| s.settings.notify = false);
        updates.borrow_and_update();
        assert!(tracker.publish(&updates, scan(), now, |_| panic!("duplicate prompt")));
        assert!(tracker.publish(&updates, Scan::Absent, now, |_| panic!("early end")));
        let end = now + Duration::from_secs(45);
        assert!(!tracker.publish(&updates, Scan::Absent, end, |_| false));
        assert_eq!(tracker.alerted.as_ref(), Some(&zoom));
        assert!(tracker.publish(&updates, Scan::Absent, end, |event| {
            event == CallEvent::Ended(zoom)
        }));
        assert!(tracker.alerted.is_none());
    }

    #[test]
    fn a_reload_pauses_detection_but_only_disabling_it_forgets_the_call() {
        let mut config = MonitorSettings {
            settings: MeetingDetectionSettings {
                enabled: true,
                ..Default::default()
            },
            listening: false,
        };
        let mut call = CallTracker::default();
        let now = Instant::now();
        let scan = || {
            Scan::Present(Detection {
                app: "Zoom".into(),
                process: "zoom.exe".into(),
                owner: Some((7, 12)),
            })
        };
        assert!(!call.ready(&config));
        config.listening = true;
        assert!(call.ready(&config));
        assert!(matches!(
            call.observe(scan(), now),
            Some(CallEvent::Detected(_))
        ));
        assert_eq!(call.observe(Scan::Absent, now), None);
        config.listening = false;
        assert!(!call.ready(&config));
        config.listening = true;
        assert!(call.ready(&config));
        let after_reload = now + Duration::from_secs(60);
        assert_eq!(call.observe(Scan::Absent, after_reload), None);
        assert_eq!(call.observe(scan(), after_reload), None);
        config.settings.enabled = false;
        assert!(!call.ready(&config));
        assert!(call.alerted.is_none());
    }
}

#[derive(Clone, Default)]
struct CallTracker {
    alerted: Option<Detection>,
    missing_since: Option<Instant>,
}

#[derive(Debug, PartialEq)]
enum CallEvent {
    Detected(Detection),
    Ended(Detection),
}

impl CallTracker {
    fn ready(&mut self, config: &MonitorSettings) -> bool {
        if !config.settings.enabled {
            *self = Self::default();
            return false;
        }
        if !config.listening {
            // Native recording can outlive a WebView reload. Keep ownership
            // and exclude the unobserved interval from the end grace.
            self.missing_since = None;
            return false;
        }
        true
    }

    /// Tauri can reject an emit. Preserve the transition for a later scan
    /// while the signal still holds. Delivery to JavaScript is unacknowledged.
    fn publish(
        &mut self,
        updates: &watch::Receiver<MonitorSettings>,
        scan: Scan,
        now: Instant,
        send: impl FnOnce(CallEvent) -> bool,
    ) -> bool {
        if updates.has_changed().unwrap_or(true) {
            return false;
        }
        let mut next = self.clone();
        if next.observe(scan, now).is_some_and(|event| !send(event)) {
            return false;
        }
        *self = next;
        true
    }

    fn observe(&mut self, scan: Scan, now: Instant) -> Option<CallEvent> {
        match scan {
            Scan::Present(found) => {
                self.missing_since = None;
                if self.alerted.as_ref() == Some(&found) {
                    return None;
                }
                self.alerted = Some(found.clone());
                Some(CallEvent::Detected(found))
            }
            Scan::Unavailable => {
                // A failed scan breaks the run of confirmed negative samples.
                self.missing_since = None;
                None
            }
            Scan::Absent => {
                self.alerted.as_ref()?;
                let since = *self.missing_since.get_or_insert(now);
                if now.duration_since(since) < Duration::from_secs(45) {
                    return None;
                }
                self.missing_since = None;
                self.alerted.take().map(CallEvent::Ended)
            }
        }
    }
}

/// Load the saved preference at startup, but wait for the main WebView to
/// subscribe. Otherwise a call already in progress can lose its one prompt.
pub fn initialize<R: Runtime>(app: &AppHandle<R>) {
    let (sender, mut updates) = watch::channel(MonitorSettings {
        settings: load_settings_from_disk(),
        listening: false,
    });
    if MONITOR.set(sender).is_err() {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut call = CallTracker::default();
        let initial_delay = Duration::from_secs(2);
        let mut delay = initial_delay;
        loop {
            let config = updates.borrow_and_update().clone();
            if !call.ready(&config) {
                delay = initial_delay;
                if updates.changed().await.is_err() {
                    break;
                }
                continue;
            }
            let settings = config.settings;

            tokio::select! {
                changed = updates.changed() => {
                    if changed.is_err() { break; }
                    delay = initial_delay;
                    continue;
                }
                _ = tokio::time::sleep(delay) => {}
            }

            delay = Duration::from_secs(settings.interval_secs.clamp(3, 3600));
            let notify = settings.notify;
            let current = call.alerted.clone();
            let scan = tokio::task::spawn_blocking(move || {
                scan_for_meeting_app(&settings, current.as_ref())
            })
            .await
            .unwrap_or(Scan::Unavailable);
            let sent = call.publish(&updates, scan, Instant::now(), |event| {
                match event {
                    CallEvent::Detected(found) => {
                        app.emit_to("main", "meeting-detected", found.payload(notify))
                    }
                    CallEvent::Ended(found) => app.emit_to(
                        "main",
                        "meeting-ended",
                        MeetingEndedPayload {
                            app: found.app,
                            process: found.process,
                        },
                    ),
                }
                .is_ok()
            });
            if !sent {
                delay = initial_delay;
            }
        }
    });
}

fn monitor() -> Result<&'static watch::Sender<MonitorSettings>, String> {
    MONITOR
        .get()
        .ok_or_else(|| "Meeting detection not initialized".into())
}

// ============================================================================
// Tauri commands
// ============================================================================

#[tauri::command]
pub async fn get_meeting_detection_settings() -> Result<MeetingDetectionSettings, String> {
    Ok(monitor()?.borrow().settings.clone())
}

#[tauri::command]
pub async fn set_meeting_detection_settings(
    settings: MeetingDetectionSettings,
) -> Result<(), String> {
    let monitor = monitor()?;
    let mut settings = settings;
    settings.interval_secs = settings.interval_secs.clamp(3, 3600);

    save_settings_to_disk(&settings)?;
    monitor.send_modify(|config| config.settings = settings);
    Ok(())
}

/// Apply the watch update on receipt, like page-load suspension. A separate
/// async task could wake after its WebView has already started reloading.
#[tauri::command]
pub fn start_meeting_detection() -> Result<(), String> {
    monitor()?.send_modify(|config| config.listening = true);
    Ok(())
}

/// The initial navigation can precede native setup. The monitor also starts
/// paused, so there is nothing to suspend in that case.
#[tauri::command]
pub fn stop_meeting_detection() {
    if let Some(monitor) = MONITOR.get() {
        monitor.send_modify(|config| config.listening = false);
    }
}
