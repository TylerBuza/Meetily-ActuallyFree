//! Meeting Detection.
//!
//! A lightweight background monitor that watches the list of running processes
//! and, when it sees a known meeting/conferencing app start (Zoom, Teams,
//! Slack huddles, Webex, …), emits a `meeting-detected` event so the
//! UI can offer a one-click "Start recording". Fully local — no network, no
//! telemetry; just process-name matching via `sysinfo`.
//!
//! Everything is user-configurable and persisted install-locally in
//! `meeting_detection.json`: the poll interval, the list of app keywords to
//! watch, and an "ignored apps" list to suppress false positives.

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Runtime};

/// Global run flag for the monitor loop. Setting this to `false` makes the
/// currently-running loop exit on its next tick.
static MONITOR_GENERATION: AtomicU64 = AtomicU64::new(0);
/// Current settings, shared with the running loop so changes apply live.
static SETTINGS: Mutex<Option<MeetingDetectionSettings>> = Mutex::new(None);

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MeetingDetectionSettings {
    /// Master on/off switch.
    pub enabled: bool,
    /// How often to scan the process list, in seconds.
    pub interval_secs: u64,
    /// Process-name keywords that indicate a meeting app (matched
    /// case-insensitively as substrings of the executable name).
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
    /// Windows CapabilityAccessManager reports active mic/camera use.
    active_media: bool,
}

#[derive(Clone, Serialize)]
struct MeetingEndedPayload {
    app: String,
    process: String,
}

/// True for our own process — never treat Meetily as a "meeting app".
fn is_self_process(name: &str) -> bool {
    let n = name.to_lowercase();
    n.contains("meetily") || n.contains("meetily-actually")
}

/// Scan the process list once and, if a (non-ignored) meeting app is present,
/// return `(friendly_name, process_name, active_media)`.
///
/// - On Windows, when CapabilityAccessManager reports mic/camera holders, we
///   only alert if a *known* meeting app is among them.
/// - On macOS, Core Audio reports per-process microphone input and audio output
///   (`kAudioProcessPropertyIsRunningInput` / `IsRunningOutput`). macOS requires
///   active media instead of falling back to idle process names, so background
///   apps like Microsoft Teams or Zoom updaters do not trigger false alerts.
///   While a meeting is already active (`active_app == Some(...)`), active
///   audio output on that same app also keeps the call alive if the user mutes
///   their mic in an app that drops input capture on mute.
fn scan_for_meeting_app(
    settings: &MeetingDetectionSettings,
    active_app: Option<&str>,
) -> Option<(String, String, bool)> {
    use sysinfo::System;

    let mut sys = System::new();
    sys.refresh_processes_specifics(sysinfo::ProcessesToUpdate::All, true, sysinfo::ProcessRefreshKind::new());

    #[cfg(windows)]
    let (media_in_use, browser_meeting_pids, require_active_media) = (
        windows_media_in_use_exes(),
        windows_browser_meeting_pids(),
        false,
    );
    #[cfg(target_os = "macos")]
    let (media_in_use, browser_meeting_pids, require_active_media) = (
        macos_media_in_use_names(&sys, settings, active_app),
        HashSet::<u32>::new(),
        true,
    );
    #[cfg(not(any(windows, target_os = "macos")))]
    let (media_in_use, browser_meeting_pids, require_active_media) = {
        let _ = active_app;
        (HashSet::new(), HashSet::<u32>::new(), false)
    };

    select_meeting_app(
        settings,
        media_in_use,
        require_active_media,
        sys.processes().values().map(|process| {
            let name = process.name().to_string_lossy().to_lowercase();
            let browser_meeting = is_browser(&name) && browser_meeting_pids.contains(&process.pid().as_u32());
            (name, browser_meeting)
        }),
    )
}

fn select_meeting_app(
    settings: &MeetingDetectionSettings,
    mut media_in_use: HashSet<String>,
    require_active_media: bool,
    processes: impl Iterator<Item = (String, bool)>,
) -> Option<(String, String, bool)> {
    let ignored: Vec<String> = settings
        .ignored_apps
        .iter()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();

    let is_skipped = |name: &str| -> bool {
        if name.is_empty() || is_self_process(name) {
            return true;
        }
        ignored.iter().any(|ig| name.contains(ig))
    };

    // Ignored leases are not evidence either for or against a call. Remaining
    // leases are normalized executable names (including packaged Teams); only
    // the actual holder may supply active_media to Labs auto-start.
    media_in_use.retain(|name| !is_skipped(name));
    if require_active_media && media_in_use.is_empty() {
        return None;
    }

    // Collect and pick deterministically so multi-process apps (e.g. Microsoft
    // Teams on macOS with MSTeams + WebView + ModuleHost + agents) do not flip
    // between process names across scans as sysinfo's HashMap order changes.
    let mut best: Option<(String, String, bool)> = None;
    let mut consider = |candidate: (String, String, bool)| {
        let replace = match &best {
            None => true,
            Some(cur) => (!cur.2 && candidate.2) || (cur.2 == candidate.2 && (candidate.0.as_str(), candidate.1.as_str()) < (cur.0.as_str(), cur.1.as_str())),
        };
        if replace {
            best = Some(candidate);
        }
    };

    for (name, browser_meeting) in processes {
        let active_media = media_in_use.contains(&name);
        if is_skipped(&name) || ((require_active_media || !media_in_use.is_empty()) && !active_media) {
            continue;
        }
        if active_media && browser_meeting {
            consider(("Browser meeting".into(), name, true));
            continue;
        }
        for keyword in &settings.meeting_apps {
            let kw = keyword.trim().to_lowercase();
            if kw.is_empty() {
                continue;
            }
            if process_matches_keyword(&name, &kw) {
                consider((friendly_name(&kw), name, active_media));
                break;
            }
        }
    }
    best
}

/// macOS: lowercase process names currently capturing microphone input via Core
/// Audio (`kAudioProcessPropertyIsRunningInput`). If a meeting is already
/// active (`active_app == Some(friendly)`), processes belonging to that same
/// app that are actively playing audio (`kAudioProcessPropertyIsRunningOutput`)
/// are also included so muting the microphone mid-call does not prematurely end
/// detection while remote participants are still speaking.
#[cfg(target_os = "macos")]
fn macos_media_in_use_names(
    sys: &sysinfo::System,
    settings: &MeetingDetectionSettings,
    active_app: Option<&str>,
) -> HashSet<String> {
    let Ok(processes) = cidre::core_audio::System::processes() else {
        return HashSet::new();
    };
    let mut out = HashSet::new();
    for p in processes {
        let running_in = p.is_running_input().unwrap_or(false);
        let running_out = active_app.is_some() && p.is_running_output().unwrap_or(false);
        if !running_in && !running_out {
            continue;
        }
        let Ok(raw_pid) = p.pid() else { continue };
        let Ok(pid) = u32::try_from(raw_pid) else { continue };
        let Some(proc_info) = sys.process(sysinfo::Pid::from_u32(pid)) else { continue };
        let name = proc_info.name().to_string_lossy().trim().to_lowercase();
        if name.is_empty() || is_self_process(&name) {
            continue;
        }
        if running_in {
            out.insert(name);
            continue;
        }
        // Output-only keep-alive: only keep the currently active meeting app
        // alive, never start a new detection from notification chimes or media.
        if let Some(expected_app) = active_app {
            let bundle_id = p
                .bundle_id()
                .ok()
                .map(|b| b.to_string().trim().to_lowercase())
                .unwrap_or_default();
            let matches_active = settings.meeting_apps.iter().any(|kw| {
                let kw = kw.trim().to_lowercase();
                !kw.is_empty()
                    && friendly_name(&kw) == expected_app
                    && (process_matches_keyword(&name, &kw)
                        || (!bundle_id.is_empty() && process_matches_keyword(&bundle_id, &kw)))
            });
            if matches_active {
                out.insert(name);
            }
        }
    }
    out
}

/// Whether two detections represent the same ongoing meeting (same friendly app
/// and same active-media strength), even if a multi-process app like Microsoft
/// Teams reports a different helper executable name on a later scan.
fn is_same_detected_meeting(
    previous: Option<&(String, String, bool)>,
    friendly: &str,
    active_media: bool,
) -> bool {
    matches!(
        previous,
        Some((prev_friendly, _, prev_active))
            if prev_friendly == friendly && *prev_active == active_media
    )
}

/// Windows: executables currently holding microphone or webcam via
/// CapabilityAccessManager NonPackaged consent-store entries
/// (LastUsedTimeStart > LastUsedTimeStop ⇒ in use).
#[cfg(windows)]
fn windows_media_in_use_exes() -> std::collections::HashSet<String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let mut out = std::collections::HashSet::new();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    for cap in ["microphone", "webcam"] {
        for suffix in ["NonPackaged", ""] {
            let path = format!(
                "Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\{cap}\\{suffix}"
            );
            let Ok(root) = hkcu.open_subkey(&path) else { continue };
            let Ok(keys) = root.enum_keys().collect::<Result<Vec<_>, _>>() else { continue };
            for key_name in keys {
            if key_name.eq_ignore_ascii_case("NonPackaged") { continue; }
            let Ok(sub) = root.open_subkey(&key_name) else {
                continue;
            };
            // Values are FILETIME-like u64; Start > Stop means currently open.
            let start: u64 = sub.get_value("LastUsedTimeStart").unwrap_or(0);
            let stop: u64 = sub.get_value("LastUsedTimeStop").unwrap_or(0);
            if start == 0 {
                continue;
            }
            // 0xFFFFFFFFFFFFFFFF stop means "still in use" on some builds;
            // otherwise start > stop.
            let in_use = stop == u64::MAX || start > stop;
            if !in_use {
                continue;
            }
            // Key names look like C:#Program Files#...#Teams.exe
            let exe = key_name
                .rsplit('#')
                .next()
                .unwrap_or(&key_name)
                .to_lowercase();
            if exe.ends_with(".exe") {
                out.insert(exe);
            } else if key_name.to_lowercase().contains("msteams") {
                // Packaged Teams stores a package family name rather than an exe.
                out.insert("ms-teams.exe".into());
            }
            }
        }
    }
    out
}

fn is_browser(name: &str) -> bool {
    matches!(name, "chrome.exe" | "msedge.exe" | "firefox.exe")
}

#[cfg(windows)]
fn windows_browser_meeting_pids() -> std::collections::HashSet<u32> {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{EnumWindows, GetWindowTextLengthW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible};
    unsafe extern "system" fn visit(hwnd: HWND, state: isize) -> i32 {
        let matches = &mut *(state as *mut std::collections::HashSet<u32>);
        if IsWindowVisible(hwnd) == 0 { return 1; }
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 || len > 1024 { return 1; }
        let mut title = vec![0u16; len as usize + 1];
        let copied = GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32);
        if copied <= 0 { return 1; }
        let title = String::from_utf16_lossy(&title[..copied as usize]).to_lowercase();
        if browser_title_is_meeting(&title) {
            let mut pid = 0u32;
            GetWindowThreadProcessId(hwnd, &mut pid);
            if pid != 0 { matches.insert(pid); }
        }
        1
    }
    let mut matches = std::collections::HashSet::new();
    unsafe { EnumWindows(Some(visit), &mut matches as *mut _ as isize); }
    matches
}

#[cfg(windows)]
fn browser_title_is_meeting(title: &str) -> bool {
    let title = title.to_lowercase();
    ["google meet", "meet.google.com", "zoom meeting", "zoom.us/j/", "meeting | microsoft teams", "teams.microsoft.com", "slack huddle"]
        .iter().any(|needle| title.contains(needle))
}

/// Does a process name match a meeting-app keyword?
///
/// We deliberately do NOT use a raw substring test. Naive `contains("teams")`
/// famously matches `steamservice.exe` (Steam) — `s[teams]ervice` — and reports
/// a phantom "Microsoft Teams meeting." Instead we split the process name into
/// alphanumeric tokens (so `.exe`, `-`, `_`, spaces, and digits are boundaries)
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
    use super::{is_same_detected_meeting, is_self_process, process_matches_keyword};

    #[test]
    fn ignored_holders_do_not_block_a_prompt_or_authorize_auto_start() {
        let mut settings = super::MeetingDetectionSettings::default();
        settings.ignored_apps = vec![" LGHub ".into()];
        let scan = |holders: &[&str]| super::select_meeting_app(
            &settings, holders.iter().map(|s| s.to_string()).collect(),
            false,
            ["lghub_agent.exe", "ms-teams.exe"].into_iter().map(|s| (s.into(), false)),
        );
        let teams = |active| Some(("Microsoft Teams".into(), "ms-teams.exe".into(), active));
        assert_eq!(scan(&["lghub_agent.exe", "meetily.exe"]), teams(false));
        assert_eq!(scan(&["lghub_agent.exe", "ms-teams.exe"]), teams(true));
        assert_eq!(scan(&["other-recorder.exe"]), None);
        assert_eq!(scan(&["ms-teams-updater.exe"]), None);
    }

    #[test]
    fn macos_active_media_requirement_ignores_idle_teams_processes() {
        let settings = super::MeetingDetectionSettings::default();
        let idle_teams = [
            "msteams",
            "microsoft teams webview",
            "microsoft teams modulehost",
            "com.microsoft.teams2.agent",
            "teamswidgetextension",
        ];
        // Idle Teams with no active Core Audio input must not trigger.
        let detected = super::select_meeting_app(
            &settings,
            Default::default(),
            true,
            idle_teams.into_iter().map(|s| (s.into(), false)),
        );
        assert_eq!(detected, None);

        // Meetily itself holding the mic must not trigger either.
        let self_only = super::select_meeting_app(
            &settings,
            ["meetily".to_string()].into_iter().collect(),
            true,
            idle_teams.into_iter().map(|s| (s.into(), false)),
        );
        assert_eq!(self_only, None);

        // Once a Teams helper actively captures the mic, detection fires with active_media=true.
        let in_call = super::select_meeting_app(
            &settings,
            ["microsoft teams webview".to_string()].into_iter().collect(),
            true,
            idle_teams.into_iter().map(|s| (s.into(), false)),
        );
        assert_eq!(
            in_call,
            Some(("Microsoft Teams".into(), "microsoft teams webview".into(), true))
        );
    }

    #[test]
    fn multi_process_selection_is_deterministic_and_deduplicated_by_app() {
        let settings = super::MeetingDetectionSettings::default();
        let order_a = ["msteams", "microsoft teams webview", "com.microsoft.teams2.agent"];
        let order_b = ["com.microsoft.teams2.agent", "msteams", "microsoft teams webview"];
        let res_a = super::select_meeting_app(
            &settings,
            Default::default(),
            false,
            order_a.into_iter().map(|s| (s.into(), false)),
        );
        let res_b = super::select_meeting_app(
            &settings,
            Default::default(),
            false,
            order_b.into_iter().map(|s| (s.into(), false)),
        );
        assert_eq!(res_a, res_b);
        assert!(is_same_detected_meeting(res_a.as_ref(), "Microsoft Teams", false));
        assert!(!is_same_detected_meeting(res_a.as_ref(), "Microsoft Teams", true));
        assert!(!is_same_detected_meeting(res_a.as_ref(), "Zoom", false));
    }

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

    #[cfg(windows)]
    #[test]
    fn browser_title_requires_meeting_context() {
        assert!(super::browser_title_is_meeting("Google Meet - Project Sync"));
        assert!(super::browser_title_is_meeting("Meeting | Microsoft Teams - Edge"));
        assert!(!super::browser_title_is_meeting("Meetily documentation - Chrome"));
        assert!(!super::browser_title_is_meeting("Microsoft Teams home - Edge"));
    }
}

/// Start (or restart) the background monitor with the given settings.
fn start_monitor<R: Runtime>(app: &AppHandle<R>) {
    // A generation token prevents an old sleeping loop from reviving after a restart.
    let generation = MONITOR_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;

    let settings = {
        let guard = SETTINGS.lock().unwrap();
        guard.clone().unwrap_or_default()
    };
    if !settings.enabled {
        log::info!("Meeting detection disabled; monitor not started");
        return;
    }

    let app = app.clone();

    tauri::async_runtime::spawn(async move {
        log::info!("🔍 Meeting detection monitor started");
        // Whether we've already alerted for the currently-ongoing meeting app,
        // so we prompt once per meeting rather than every tick.
        let mut alerted: Option<(String, String, bool)> = None;
        let mut missing_since: Option<std::time::Instant> = None;

        // Give the loop a moment before the first heavy scan.
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;

        while MONITOR_GENERATION.load(Ordering::SeqCst) == generation {
            let current = {
                let guard = SETTINGS.lock().unwrap();
                guard.clone().unwrap_or_default()
            };
            if !current.enabled {
                break;
            }

            let scan_settings = current.clone();
            let active_app = alerted.as_ref().map(|(friendly, _, _)| friendly.clone());
            let scan = match tokio::task::spawn_blocking(move || {
                scan_for_meeting_app(&scan_settings, active_app.as_deref())
            })
            .await
            {
                Ok(scan) => scan,
                Err(error) => { log::warn!("Meeting detection scan failed: {error}"); None }
            };
            if MONITOR_GENERATION.load(Ordering::SeqCst) != generation { break; }
            // A process-only fallback must not keep a formerly active meeting
            // alive after its microphone lease ends while the app stays open.
            let scan = match (alerted.as_ref(), scan) {
                (Some((prev_app, _, true)), Some((cand_app, _, false))) if prev_app == &cand_app => None,
                (_, other) => other,
            };
            match scan {
                Some((friendly, process, active_media)) => {
                    missing_since = None;
                    if !is_same_detected_meeting(alerted.as_ref(), &friendly, active_media) {
                        alerted = Some((friendly.clone(), process.clone(), active_media));
                        log::info!("🔔 Meeting app detected: {} ({})", friendly, process);
                        let _ = app.emit(
                            "meeting-detected",
                            MeetingDetectedPayload {
                                app: friendly,
                                process,
                                notify: current.notify,
                                active_media,
                            },
                        );
                    }
                }
                None => {
                    if let Some((app_name, process, _)) = &alerted {
                        let since = missing_since.get_or_insert_with(std::time::Instant::now);
                        if since.elapsed() >= std::time::Duration::from_secs(45) {
                            let _ = app.emit("meeting-ended", MeetingEndedPayload { app: app_name.clone(), process: process.clone() });
                            alerted = None;
                            missing_since = None;
                        }
                    }
                }
            }

            let interval = current.interval_secs.clamp(3, 3600);
            tokio::time::sleep(std::time::Duration::from_secs(interval)).await;
        }

        log::info!("🔍 Meeting detection monitor stopped");
    });
}

/// Called once at app startup to load persisted settings and start the monitor
/// if the user had it enabled.
pub fn initialize<R: Runtime>(app: &AppHandle<R>) {
    let settings = load_settings_from_disk();
    {
        let mut guard = SETTINGS.lock().unwrap();
        *guard = Some(settings.clone());
    }
    if settings.enabled {
        start_monitor(app);
    }
}

// ============================================================================
// Tauri commands
// ============================================================================

#[tauri::command]
pub async fn get_meeting_detection_settings() -> Result<MeetingDetectionSettings, String> {
    let guard = SETTINGS.lock().unwrap();
    Ok(guard.clone().unwrap_or_else(load_settings_from_disk))
}

#[tauri::command]
pub async fn set_meeting_detection_settings<R: Runtime>(
    app: AppHandle<R>,
    settings: MeetingDetectionSettings,
) -> Result<(), String> {
    // Sanity-clamp the interval.
    let mut settings = settings;
    settings.interval_secs = settings.interval_secs.clamp(3, 3600);

    save_settings_to_disk(&settings)?;
    {
        let mut guard = SETTINGS.lock().unwrap();
        *guard = Some(settings.clone());
    }

    // Apply immediately: (re)start or stop the monitor.
    if settings.enabled {
        start_monitor(&app);
    } else {
        MONITOR_GENERATION.fetch_add(1, Ordering::SeqCst);
    }
    Ok(())
}

/// Manually (re)start the monitor using current settings.
#[tauri::command]
pub async fn start_meeting_detection<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    start_monitor(&app);
    Ok(())
}

/// Manually stop the monitor.
#[tauri::command]
pub async fn stop_meeting_detection() -> Result<(), String> {
    MONITOR_GENERATION.fetch_add(1, Ordering::SeqCst);
    Ok(())
}
