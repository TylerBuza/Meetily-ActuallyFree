//! A running app or a ConsentStore entry can outlive a call, even within one
//! process lifetime. Only a live, attributable capture session can start one.

use super::{
    ignored, meeting_name, process_matches_keyword, Detection, MeetingDetectionSettings, Scan,
};
use crate::audio::windows_audio_sessions::{active_session_pids, SessionOwners};
use sysinfo::{Pid, System};
use windows::Win32::Media::Audio::{eCapture, eRender};

#[derive(Clone)]
struct Process {
    name: String,
    parent: Option<u32>,
    started: u64, // Unix seconds, as reported by sysinfo
}

pub(super) fn detect(
    system: &System,
    settings: &MeetingDetectionSettings,
    current: Option<&Detection>,
) -> Scan {
    select(
        settings,
        current,
        |pid| {
            if pid == std::process::id() {
                return None;
            }
            let p = system.process(Pid::from_u32(pid))?;
            Some(Process {
                name: p.name().to_string_lossy().to_lowercase(),
                parent: p.parent().map(|pid| pid.as_u32()),
                started: p.start_time(),
            })
        },
        active_session_pids(eCapture).ok(),
        || active_session_pids(eRender).ok(),
        browser_has_meeting_window,
    )
}

fn is_browser(name: &str) -> bool {
    matches!(name, "chrome.exe" | "msedge.exe" | "firefox.exe")
}

fn is_teams(name: &str) -> bool {
    matches!(name, "ms-teams.exe" | "msteams.exe" | "teams.exe")
}

fn is_zoom(name: &str) -> bool {
    matches!(
        name,
        "zoom.exe"
            | "zoomworkplace.exe"
            | "zoom workplace.exe"
            | "zoom meetings.exe"
            | "zoom rooms.exe"
            | "zoomrooms.exe"
    )
}

fn client_name(settings: &MeetingDetectionSettings, name: &str) -> Option<String> {
    // These defaults can authorize recording. A mic open in TeamSpeak, ZoomIt
    // or an updater is independent of any idle Teams or Zoom client.
    meeting_name(settings, |kw| match kw {
        "teams" | "msteams" => is_teams(name) && process_matches_keyword(name, kw),
        "zoom" => is_zoom(name),
        _ => process_matches_keyword(name, kw),
    })
}

fn session_owner(
    mut pid: u32,
    process: &impl Fn(u32) -> Option<Process>,
    settings: &MeetingDetectionSettings,
) -> Option<Detection> {
    // Only follow known helper relationships. Launching a recorder from
    // Teams, or another app using WebView2, doesn't make it a Teams call.
    for _ in 0..10 {
        let p = process(pid)?;
        if pid == 0 || ignored(settings, &p.name) || p.started == 0 {
            return None;
        }
        let parent = p.parent.and_then(process);
        let host = parent.as_ref().map(|p| p.name.as_str());
        let follow = match p.name.as_str() {
            "msedgewebview2.exe" => host == Some("msedgewebview2.exe") || is_teams(host?),
            "cpthost.exe" => host == Some("cpthost.exe") || is_zoom(host?),
            // A client can move capture and playback among its own children.
            name if host == Some(name) => true,
            name => {
                let app = if is_browser(name) {
                    "Browser meeting".into()
                } else {
                    client_name(settings, name)?
                };
                return Some(Detection {
                    app,
                    process: p.name,
                    owner: Some((pid, p.started)),
                });
            }
        };
        // A parent PID can be reused after the original process exits.
        if !follow || p.parent == Some(pid) || parent?.started > p.started {
            return None;
        }
        pid = p.parent?;
    }
    None
}

fn select(
    settings: &MeetingDetectionSettings,
    current: Option<&Detection>,
    process: impl Fn(u32) -> Option<Process>,
    capture: Option<SessionOwners>,
    playback: impl FnOnce() -> Option<SessionOwners>,
    meeting_window: impl Fn(u32) -> bool,
) -> Scan {
    // Pin the call through the end grace. Another Teams instance, or a call
    // in a second app, must not inherit this recording's automatic Stop.
    if let Some(call) = current {
        let Some((pid, started)) = call.owner else {
            return Scan::Absent;
        };
        let Some(owner) = process(pid) else {
            return Scan::Absent;
        };
        if owner.started == 0 {
            return Scan::Unavailable;
        }
        if owner.name != call.process
            || owner.started != started
            || ignored(settings, &owner.name)
            || (!is_browser(&owner.name) && client_name(settings, &owner.name).is_none())
        {
            return Scan::Absent;
        }
    }
    let Some(capture) = capture else {
        return Scan::Unavailable;
    };
    let resolve = |&pid| session_owner(pid, &process, settings);
    if let Some(call) = current {
        // Switching tabs may hide the browser marker mid-call. The same active
        // microphone owner can continue even while its meeting tab is hidden.
        if capture
            .pids
            .iter()
            .filter_map(resolve)
            .any(|d| d.owner == call.owner)
        {
            return Scan::Present(call.clone());
        }
    } else {
        // Prefer a desktop owner over an ambiguous browser and avoid checking
        // any browser windows when a desktop owner already qualifies.
        let mut candidates: Vec<_> = capture.pids.iter().filter_map(resolve).collect();
        candidates
            .sort_unstable_by(|a, b| (is_browser(&a.process), a).cmp(&(is_browser(&b.process), b)));
        candidates.dedup();
        if let Some(found) = candidates.into_iter().find(|candidate| {
            !is_browser(&candidate.process)
                || candidate.owner.is_some_and(|(pid, _)| meeting_window(pid))
        }) {
            return Scan::Present(found);
        }
    }
    if capture.incomplete {
        return Scan::Unavailable;
    }

    // Some clients release capture on mute. Only the already matched desktop
    // process can keep the call alive via playback. Browser audio can belong
    // to another tab. Neither playback nor a window can initiate a recording.
    if let Some(call) = current.filter(|c| !is_browser(&c.process)) {
        let Some(render) = playback() else {
            return Scan::Unavailable;
        };
        if render
            .pids
            .iter()
            .filter_map(resolve)
            .any(|d| d.owner == call.owner)
        {
            return Scan::Present(call.clone());
        }
        if render.incomplete {
            return Scan::Unavailable;
        }
    }
    Scan::Absent
}

// Inspect only a capturing browser's visible windows. The callback returns a
// boolean; no title string is built, logged, stored or put in an event.
fn browser_has_meeting_window(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible,
    };
    struct Search {
        pid: u32,
        found: bool,
    }
    unsafe extern "system" fn visit(hwnd: HWND, state: isize) -> i32 {
        // EnumWindows invokes this callback synchronously on the caller's thread.
        let search = &mut *(state as *mut Search);
        let mut pid = 0;
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid != search.pid || IsWindowVisible(hwnd) == 0 {
            return 1;
        }
        let mut text = [0u16; 1025];
        let n = GetWindowTextW(hwnd, text.as_mut_ptr(), text.len() as i32);
        if n > 0 && browser_meeting_context(&text[..n as usize]) {
            search.found = true;
            return 0;
        }
        1
    }
    let mut search = Search { pid, found: false };
    unsafe { EnumWindows(Some(visit), &mut search as *mut _ as isize) };
    search.found
}

fn browser_meeting_context(text: &[u16]) -> bool {
    [
        "google meet",
        "meet.google.com",
        "zoom meeting",
        "zoom.us/j/",
        "meeting | microsoft teams",
        "teams.microsoft.com/l/meetup-join/",
        "slack huddle",
    ]
    .iter()
    .any(|marker| {
        text.windows(marker.len()).any(|part| {
            part.iter().zip(marker.bytes()).all(|(&unit, ch)| {
                unit == u16::from(ch) || unit == u16::from(ch.to_ascii_uppercase())
            })
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::meeting_detection::{CallEvent, CallTracker};
    use std::collections::HashMap;
    use std::time::{Duration, Instant};

    fn apps() -> HashMap<u32, Process> {
        [
            (1, "ms-teams.exe", None),
            (2, "msedgewebview2.exe", Some(1)),
            (3, "lghub_agent.exe", None),
            (4, "meetily.exe", None),
            (5, "msedgewebview2.exe", Some(4)),
            (6, "chrome.exe", None),
            (7, "chrome.exe", Some(6)),
            (8, "chrome.exe", None),
            (9, "zoom.exe", None),
            (10, "recorder.exe", Some(1)),
            (11, "cpthost.exe", Some(9)),
            (12, "msedgewebview2.exe", Some(2)),
            (13, "msedgewebview2.exe", Some(9)),
            (14, "ms-teams.exe", None),
            (15, "cpthost.exe", Some(1)),
            (16, "zoom.exe", Some(9)),
            (17, "ms-teams.exe", Some(1)),
            (18, "teamspeak.exe", None),
            (19, "zoomit.exe", None),
            (20, "ms-teams-updater.exe", None),
        ]
        .into_iter()
        .map(|(pid, name, parent)| {
            (
                pid,
                Process {
                    name: name.into(),
                    parent,
                    started: 100,
                },
            )
        })
        .collect()
    }

    fn sessions(pids: &[u32]) -> SessionOwners {
        SessionOwners {
            pids: pids.iter().copied().collect(),
            incomplete: false,
        }
    }

    fn teams() -> Detection {
        Detection {
            app: "Microsoft Teams".into(),
            process: "ms-teams.exe".into(),
            owner: Some((1, 100)),
        }
    }

    fn zoom() -> Detection {
        Detection {
            app: "Zoom".into(),
            process: "zoom.exe".into(),
            owner: Some((9, 100)),
        }
    }

    fn scan(current: Option<&Detection>, capture: &[u32], playback: &[u32]) -> Scan {
        let p = apps();
        select(
            &Default::default(),
            current,
            |pid| p.get(&pid).cloned(),
            Some(sessions(capture)),
            || Some(sessions(playback)),
            |_| false,
        )
    }

    #[test]
    fn idle_clients_and_ignored_holders_cannot_consume_the_first_prompt() {
        // #76: empty history and stale open leases used to produce different
        // false positives. Both now have exactly the same input: no live mic.
        let p = apps();
        let settings = MeetingDetectionSettings {
            ignored_apps: vec![" LGHub ".into()],
            ..Default::default()
        };
        let check = |mic| {
            select(
                &settings,
                None,
                |pid| p.get(&pid).cloned(),
                mic,
                || panic!("idle playback cannot authorize a call"),
                |_| panic!("no active browser capture"),
            )
        };
        for (pid, expected) in [(2, teams()), (11, zoom())] {
            let mut tracker = CallTracker::default();
            let now = Instant::now();
            for mic in [Some(sessions(&[])), Some(sessions(&[3])), None] {
                assert_eq!(tracker.observe(check(mic), now), None);
                assert!(tracker.alerted.is_none());
            }
            let joined = check(Some(sessions(&[pid, 3])));
            let Some(CallEvent::Detected(detected)) = tracker.observe(joined, now) else {
                panic!("the first live session should prompt")
            };
            assert_eq!(detected, expected);
            assert!(detected.payload(true).active_media);
        }
    }

    #[test]
    fn idle_join_mute_leave_and_rejoin_without_relaunching() {
        let mut call = CallTracker::default();
        let start = Instant::now();
        let mut tick = |seconds, capture: &[u32], render: &[u32]| {
            let sample = scan(call.alerted.as_ref(), capture, render);
            call.observe(sample, start + Duration::from_secs(seconds))
        };
        // Idle Teams and Zoom are already running. There is no registry input.
        assert_eq!(tick(0, &[], &[1, 9]), None);
        assert_eq!(tick(5, &[3, 4, 5, 10], &[9]), None);
        assert_eq!(
            tick(10, &[12, 3, 4], &[]),
            Some(CallEvent::Detected(teams()))
        );
        assert_eq!(tick(15, &[1, 2, 9], &[]), None);
        assert_eq!(tick(20, &[3], &[]), None);
        assert_eq!(tick(40, &[3], &[2]), None);
        assert_eq!(tick(150, &[3], &[1]), None);
        assert_eq!(tick(180, &[1, 3], &[]), None);
        assert_eq!(tick(200, &[3], &[]), None);
        assert_eq!(tick(244, &[3], &[]), None);
        assert_eq!(tick(245, &[3], &[]), Some(CallEvent::Ended(teams())));
        assert_eq!(tick(250, &[], &[1]), None);
        assert_eq!(tick(260, &[1], &[]), Some(CallEvent::Detected(teams())));
    }

    #[test]
    fn watched_and_ignored_apps_apply_to_helpers_and_owners() {
        let p = apps();
        let check = |ignored: &str, owners: &[u32]| {
            let settings = MeetingDetectionSettings {
                ignored_apps: vec![ignored.into()],
                ..Default::default()
            };
            select(
                &settings,
                None,
                |pid| p.get(&pid).cloned(),
                Some(sessions(owners)),
                || panic!("playback cannot start a call"),
                |_| panic!("unnecessary browser access"),
            )
        };
        assert_eq!(check(" LGHub ", &[3, 4, 5, 10]), Scan::Absent);
        assert_eq!(check(" LGHub ", &[1, 3]), Scan::Present(teams()));
        assert_eq!(check("  ", &[2, 3]), Scan::Present(teams()));
        assert_eq!(check("TeAmS", &[1, 2, 3]), Scan::Absent);
        assert_eq!(check("webview2", &[12, 3]), Scan::Absent);
        assert_eq!(check("msedge.exe", &[12, 3]), Scan::Present(teams()));
        assert_eq!(check("zoom", &[9, 11]), Scan::Absent);
        assert_eq!(check("Teams", &[1, 11]), Scan::Present(zoom()));
        assert_eq!(check("Chrome", &[7]), Scan::Absent);
        assert_eq!(check("", &[1, 7]), Scan::Present(teams()));
        assert_eq!(check("", &[0, 5, 10, 13, 15, 1234]), Scan::Absent);
        let removed = MeetingDetectionSettings {
            meeting_apps: vec!["Zoom".into()],
            ..Default::default()
        };
        assert_eq!(
            select(
                &removed,
                None,
                |pid| p.get(&pid).cloned(),
                Some(sessions(&[12])),
                || None,
                |_| false
            ),
            Scan::Absent
        );
    }

    #[test]
    fn simultaneous_calls_do_not_steal_the_end_event_or_extend_another_call() {
        for capture in [[1, 9, 11, 2], [11, 1, 2, 9]] {
            assert_eq!(scan(None, &capture, &[]), Scan::Present(teams()));
            assert_eq!(scan(Some(&zoom()), &capture, &[]), Scan::Present(zoom()));
        }
        assert_eq!(scan(Some(&teams()), &[9, 14], &[11, 14]), Scan::Absent);
        assert_eq!(scan(Some(&zoom()), &[], &[11]), Scan::Present(zoom()));
        assert_eq!(scan(None, &[11], &[]), Scan::Present(zoom()));
    }

    #[test]
    fn same_executable_helpers_share_only_their_own_root() {
        assert_eq!(scan(None, &[16], &[]), Scan::Present(zoom()));
        assert_eq!(scan(Some(&zoom()), &[], &[16]), Scan::Present(zoom()));
        assert_eq!(scan(Some(&teams()), &[17], &[]), Scan::Present(teams()));
        assert_eq!(scan(Some(&teams()), &[14], &[14]), Scan::Absent);
    }

    #[test]
    fn a_similarly_named_mic_owner_is_not_the_idle_meeting_app() {
        assert_eq!(scan(None, &[18, 19, 20], &[]), Scan::Absent);
        assert_eq!(scan(None, &[18, 19, 20, 11], &[]), Scan::Present(zoom()));
        let settings = MeetingDetectionSettings::default();
        for name in ["teams.exe", "ms-teams.exe", "msteams.exe"] {
            assert_eq!(
                client_name(&settings, name).as_deref(),
                Some("Microsoft Teams")
            );
        }
        for name in ["zoom.exe", "zoomworkplace.exe", "zoom meetings.exe"] {
            assert_eq!(client_name(&settings, name).as_deref(), Some("Zoom"));
        }
    }

    #[test]
    fn failed_or_partial_scans_are_not_evidence_of_hangup() {
        let p = apps();
        let check = |current, mic, render| {
            select(
                &Default::default(),
                current,
                |pid| p.get(&pid).cloned(),
                mic,
                || render,
                |_| false,
            )
        };
        let partial = |pids| {
            Some(SessionOwners {
                incomplete: true,
                ..sessions(pids)
            })
        };
        let call = teams();
        assert_eq!(check(None, None, Some(sessions(&[1]))), Scan::Unavailable);
        assert_eq!(check(Some(&call), None, None), Scan::Unavailable);
        assert_eq!(
            check(Some(&call), partial(&[3]), Some(sessions(&[]))),
            Scan::Unavailable
        );
        assert_eq!(
            check(Some(&call), Some(sessions(&[])), None),
            Scan::Unavailable
        );
        assert_eq!(
            check(Some(&call), Some(sessions(&[])), partial(&[])),
            Scan::Unavailable
        );
        assert_eq!(check(None, partial(&[2, 3]), None), Scan::Present(teams()));
        assert_eq!(
            check(Some(&call), Some(sessions(&[1])), None),
            Scan::Present(teams())
        );
    }

    #[test]
    fn missing_cyclic_and_reused_parents_cannot_supply_a_call() {
        let mut p = apps();
        let call = teams();
        let check = |p: &HashMap<u32, Process>, current| {
            select(
                &Default::default(),
                current,
                |pid| p.get(&pid).cloned(),
                Some(sessions(&[12])),
                || Some(sessions(&[1])),
                |_| false,
            )
        };
        p.get_mut(&1).unwrap().started += 1;
        assert_eq!(check(&p, None), Scan::Absent);
        assert_eq!(check(&p, Some(&call)), Scan::Absent);
        p.get_mut(&2).unwrap().parent = Some(12);
        assert_eq!(check(&p, None), Scan::Absent);
        p.remove(&2);
        assert_eq!(check(&p, None), Scan::Absent);
    }

    #[test]
    fn a_new_instance_cannot_inherit_a_call_even_if_windows_reuses_the_pid() {
        let mut p = apps();
        let call = teams();
        let sample = |p: &HashMap<u32, Process>, current, mic| {
            select(
                &Default::default(),
                current,
                |pid| p.get(&pid).cloned(),
                mic,
                || Some(sessions(&[])),
                |_| false,
            )
        };
        let mut tracker = CallTracker::default();
        let now = Instant::now();
        let active = || Some(sessions(&[1]));
        assert_eq!(
            tracker.observe(sample(&p, None, active()), now),
            Some(CallEvent::Detected(call.clone()))
        );
        p.get_mut(&1).unwrap().started = 0;
        assert_eq!(sample(&p, Some(&call), active()), Scan::Unavailable);
        let mut restarted = p.remove(&1).unwrap();
        assert_eq!(tracker.observe(sample(&p, Some(&call), None), now), None);
        restarted.started = 200;
        p.insert(1, restarted);
        assert_eq!(
            tracker.observe(
                sample(&p, Some(&call), active()),
                now + Duration::from_secs(45)
            ),
            Some(CallEvent::Ended(call.clone()))
        );
        let next = Detection {
            owner: Some((1, 200)),
            ..teams()
        };
        assert_eq!(
            tracker.observe(sample(&p, None, active()), now + Duration::from_secs(46)),
            Some(CallEvent::Detected(next))
        );
    }

    #[test]
    fn browser_needs_capture_and_meeting_context_in_the_same_tree() {
        let p = apps();
        let check = |pid, current| {
            select(
                &Default::default(),
                current,
                |pid| p.get(&pid).cloned(),
                Some(sessions(&[pid])),
                || panic!("browser playback is ambiguous"),
                |root| root == 6,
            )
        };
        let browser = Detection {
            app: "Browser meeting".into(),
            process: "chrome.exe".into(),
            owner: Some((6, 100)),
        };
        assert_eq!(check(7, None), Scan::Present(browser.clone()));
        assert_eq!(check(8, None), Scan::Absent);
        assert_eq!(check(5, None), Scan::Absent);
        assert_eq!(check(8, Some(&browser)), Scan::Absent);
        assert_eq!(
            scan(Some(&browser), &[7], &[]),
            Scan::Present(browser.clone())
        );
        assert_eq!(scan(Some(&browser), &[], &[7]), Scan::Absent);
        let context =
            |text: &str| browser_meeting_context(&text.encode_utf16().collect::<Vec<_>>());
        assert!(context("Google Meet - Fixture"));
        assert!(context("Meeting | Microsoft Teams - Edge"));
        assert!(context("teams.microsoft.com/l/meetup-join/fixture"));
        assert!(!context("teams.microsoft.com - Edge"));
        assert!(!context("Meetily documentation - Chrome"));
        assert!(!context("Microsoft Teams home - Edge"));
    }
}
