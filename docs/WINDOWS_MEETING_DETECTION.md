# Windows meeting detection

[#76](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/76) has two
parts. The first fix (`4b1279a`) let an ignored microphone holder such as
G HUB coexist with Teams. The follow-up reported that Windows 11 privacy
history stopped updating. With no eligible lease, launching Teams or Zoom
could consume the one prompt while the client was idle. This branch adapts
the local, unreleased `2d7f90b` and removes the remaining dependency on
microphone and webcam ConsentStore history. Even an open-looking lease from
the current process lifetime can be stale. Camera-only calls now require a
manual Start.

## Signals and ownership

- `frontend/src-tauri/src/meeting_detection.rs` loads the existing
  `meeting_detection.json` preferences (off by default). Polling starts
  suspended. In the main WebView, `app/layout.tsx` uses
  `hooks/useRecordingStartup.ts` to finish setup and the pending crash check
  together. A report blocks the provider tree until resolved. The shell then
  waits for recording notice acknowledgement and the saved microphone/output
  choices before enabling Start or meeting detection. See
  [capture startup](CAPTURE_STARTUP.md#launch-ownership-and-readiness) for
  the failure and retry paths. The minibar never owns detection.
- `frontend/src/lib/meeting-detection.ts` registers both call events and
  the notification action before invoking `start_meeting_detection`. This
  lets a call already in progress reach the listener. React teardown requests
  `stop_meeting_detection` before removing the listeners. If activation
  and suspension cross, a late reply reasserts the current shell's choice.
  Both native commands update the watch on receipt. A stable navigation
  callback shared with `TrayRecordingStart` keeps the launch alive while the
  router changes and the recording page loads. The recording's busy/idle
  transitions leave the listeners mounted so automatic Stop can still arrive.
  One native task watches preferences, runs one blocking scan at a
  time, and discards a result if settings changed during the scan. Editing the
  notification switch or interval preserves the current call. On a main
  WebView reload, `src-tauri/src/lib.rs` suspends polling until the new
  listeners subscribe. This preserves the call and resets any absence timer.
  An emit error permits a retry. A successful emit cannot establish whether
  the WebView processed an event before a crash.
- `audio/windows_audio_sessions.rs` enumerates **all active capture endpoints**
  via WASAPI. It reads session state and owner metadata, without opening an
  audio stream or measuring sample levels. A session must be active, outside
  system sounds, and have a single nonzero owner PID. `GetProcessId` must
  return `S_OK`; a shared session can return a creator PID that cannot identify
  who is capturing. The separate Zoom output warning still uses its own meter.
- `meeting_detection/windows.rs` matches that PID to a watched process.
  It follows bounded WebView2 → Teams, CptHost → Zoom, and same-executable
  chains, checks parent start times against PID reuse, and excludes Meetily
  and ignored processes throughout. The Teams and Zoom defaults use known
  client names to exclude TeamSpeak, ZoomIt and updaters. Other configured
  keywords still match token prefixes. An unrelated microphone holder cannot
  veto an independent match. Chrome, Edge and Firefox require a
  meeting marker in a visible window of the capturing browser tree. The
  callback compares a bounded UTF-16 buffer locally and returns a boolean.
  No window title, PID, device, or timestamp is logged or sent to the WebView
  by detection. Ignored names use case-insensitive substring matching. Use
  `chrome.exe`, `msedge.exe`, `firefox.exe` to ignore browser meetings. A
  broader `msedge` entry would also ignore Teams' WebView2 helper.
- A stable choice among simultaneous matches stays pinned to the same
  process instance through the end grace. Only an existing desktop call can
  continue from that owner's active playback session when mute releases the
  microphone. A browser's playback could belong to another tab. A failed
  or partial scan can still provide a positive match; uncertainty breaks
  the absence timer. If the owner exits, its disappearance is sufficient.
  `meeting-ended` follows 45 seconds of observed absence, subject to polling
  (15 seconds by default). The next call can prompt without relaunching
  the client.
- `meeting-detected` still carries `app`, `process`, `notify`, `active_media`.
  macOS and Linux report running apps with `active_media: false`. Labs can
  launch only for `true` and an idle recorder. An end or opt-out cancels
  pending preparation. Only a successful automated Start claims the matching
  Stop/save; prompt and notification clicks remain manual. `recording-launch.ts`
  gives automatic Stop a single-use request valid for 60 seconds in the
  current WebView, even when the URL changes before the recording card
  mounts. `RecordingControls.tsx` rechecks ownership on arrival, including
  after a new call in the same app. A native Start already dispatched cannot
  be withdrawn. If first confirmed after cancellation, `useRecordingStart.ts`
  alerts the user to stop manually and leaves automatic Stop disarmed. See
  [capture startup](CAPTURE_STARTUP.md) for recording lifecycle ownership.
  Detecting an app never changes which audio the user selected for capture.

## Qualification

Use `cargo test -p meetily --lib meeting_detection` with native prerequisites
on Windows. From `frontend/`, run these in **separate** Bun processes:

```text
bun test tests/lib/meeting-detection.test.ts
bun test tests/lib/meeting-automation.test.ts
bun test tests/hooks/meeting-startup.test.tsx
bun test tests/hooks/recording-start.test.tsx
bun test tests/hooks/transcript-recovery.test.tsx
bun test tests/hooks/live-device-switch.test.tsx
bun test tests/recording-notice/notice.test.tsx
bun test tests/settings/whisper-language.test.tsx
```

At `e103599`, synthetic calls to the old selector returned a prompt for
idle Teams with only ignored G HUB and for idle Zoom with no leases. A
stale Teams lease also set `active_media: true` without current capture.
The `idle_clients_and_ignored_holders_cannot_consume_the_first_prompt`
fixture verifies that only a subsequent live session can start the call.

At `27de991d` a delayed pending report and a remembered acknowledgement
allowed a simulated native scan to spend the ongoing meeting's only alert
while the dialog was open. A separate cold automatic Start sent two null
devices before a saved microphone loaded. `meeting-startup.test.tsx` mounts
the actual layout, dialogs, providers and Start hook with simulated IPC,
timers and a one-alert detector. It checks delayed, rejected and retried
reads, onboarding handoff, notice and device readiness, overlapping listener
changes, a single alert after dismissal, and the devices delivered to Start.

The native fixtures use synthetic process trees, session owners, failures
and monotonic times. They cover idle/join/mute/leave/rejoin, unrelated
holders, helper ownership, settings, simultaneous apps, browser isolation,
failed scans and the event payload. Frontend tests use simulated IPC, local
preferences and recorder state. They cover listener readiness, prompts,
opt-in, interrupted launches and Stop ownership. The recorder fixture
exercises the event listener through a successful Start, Stop and save,
then checks that a manual retry remains live.

These are heuristics. A microphone test can open a genuine session; an app
that never opens one, an unresolvable helper, or a call shorter than a poll
can be missed. Browser processes can share multiple tabs. Releasing both
audio directions on mute can still end the call after the grace period.
Persistent playback or repeated scan failures can delay automatic Stop;
check the recorder and use manual Stop if needed.

Physical Windows qualification remains open: check idle, join, extended mute,
hang-up and rejoin with Teams and Zoom still running, including G HUB, a
secondary microphone, a route change, and Labs both off and on. Verify a
manually started recording continues. The synthetic checks do not establish
real client behavior, microphone access, installed notifications or a release.
