# Capture startup

## Mute before starting

The recorder's **Mute microphone** and **Mute output** buttons are independent,
including while idle. They silence samples, not endpoint access: the normal
device requirements and selected application scope still apply. Both can be
muted. The choices belong to this recorder page, survive a failed attempt for
retry and are consumed on a successful start. A new page or session starts
unmuted. Live changes continue to use the two native mute commands.

`useRecordingStart` owns the idle choices for manual, tray, notification and
automated starts. The card locks them while starting. `recordingService` sends
`initialMutes: { microphone, system }` with the existing device/title request.
Omitting the object keeps the old unmuted default. Both Rust start paths pass
it through `RecordingManager` to `RecordingState` before publishing recording
or opening streams. `recording-started` now includes `is_microphone_muted` and
`is_system_audio_muted`. `RecordingStateContext` ignores outstanding snapshots
from before a Start/Stop, pause/resume or source mute event.

At `5ff89c4` the card applied mutes *after* the started event. A synthetic
1,024-sample callback per lane before those commands passed 545 nonzero mic
samples and 1,024 nonzero system samples into the pipeline. Native regression
`initial_mutes_apply_to_first_source_blocks_and_reset_after_cleanup` checks
all four combinations, aligned silence, source tags, independent toggles and
cleanup using `AudioCapture` at 48 kHz. `tests/hooks/recording-start.test.tsx`
uses the real controls, start hook, service and state context with synthetic
IPC to exercise the launch routes, delayed reads, startup lock, failure,
retry and next recording. These checks do not qualify a physical endpoint,
OS loopback, installed WebView, model inference or real speech.

### Tray handoff and readiness

At `f9006f6`, the native **Start Recording** menu item reloaded `/`, discarding
idle mutes even on the recorder. The item is now start-only. `tray.rs` focuses
the main window and emits `request-recording-start`. `TrayRecordingStart`
listens after setup and notice acknowledgement, then checks for a pending
click. Both paths use the single-use `take_tray_recording_start` command.
The recorder receives the request in place, or after client navigation to
`/`. Navigating elsewhere or entering a busy state cancels the handoff.
Native requests and in-memory page handoffs each expire after 60 seconds.
No tray auto-start flag survives a reload. Stop has its own menu action.

The recorder guards concurrent preflights synchronously. Only a native Start
holding the engine lifecycle lock owns the disabled tray state. The guard
refreshes the menu on success and every error path; a revision check on the UI
thread discards obsolete updates. A rejected frontend preflight needs no
native cleanup. `tray_start_tests` exercises request expiry, deduplication and
guard cleanup. `recording-start.test.tsx` exercises the shell listener, route
handoff, model preparation, failure/retry, both mutes and busy-state clicks
with mocked IPC. These tests do not exercise an installed OS tray.

## Saved capture choices

At `5ff89c4`, a synthetic store with `auto_save: false`, chosen-app capture
enabled and a numeric `executable` decoded to defaults: all computer audio
and `auto_save: true`. Both Start paths also defaulted after a read error.
The device parser accepted an output in the microphone slot and vice versa.

`recording_preferences.rs` checks `recording_preferences.json` at first open,
before registering it with plugin-store 2.4.4. That plugin ignores initial
read errors and saves registered stores on exit. The checked entries seed
the plugin's normal cache. A missing file or `{}` still means first use.
Unreadable files, invalid JSON, malformed preferences and targets without an
explicit capture mode return errors to both Start and settings callers. No
repair or reset is attempted for these errors. A running app uses the cached
store; it does not watch the file for external edits.

Old preferences from before app selection still load. A single legacy target
migrates as before; an explicitly disabled app filter can retain its choices.
With the filter enabled, `RecordingManager` rejects empty lists or blank
executables before starting the pipeline. Both Start paths validate selected
device names and roles before use. A null choice still selects the default;
a well-formed but disconnected device retains its existing same-role fallback.
macOS output continues to follow the current route.

Native filters `capture_preferences_`, `capture_device_tests` and
`target_scope_tests` cover synthetic files, old formats, role checks and
rejection before capture. Frontend `tests/hooks/recording-start.test.tsx` and
`tests/lib/recording-start-errors.test.ts` check that an empty choice reaches
validation and lane errors offer the correct fix. Native file tests exercise
the preflight and decoder, not a running Tauri store or its exit handler.

### Changes immediately before Start

At `f9006f6`, selecting **Only chosen apps** and starting while the save was
delayed still captured the previous all-audio scope in a simulated native
Start. The same happened on write failure. `lib/recording-preferences.ts`
now sequences read-modify-write operations across both pickers, the device
and gain controls, and Settings. `useAppAudio` keeps the latest pending or
failed choice in this WebView across route changes. `useRecordingStart`
waits for it before invoking native Start. An unsuccessful choice stays
visible and blocks further attempts until **Retry save** or a new selection
succeeds. A full WebView restart loads the last saved settings.

Windows process loopback uses the selected apps, so `resolve_system_device`
skips the hidden output in that mode only. Both native paths still validate
the mic and validate the output for all-computer-audio capture. The
`capture_device_tests` filter includes a synthetic invalid output for both
modes. `recording-start.test.tsx` exercises delayed and rejected saves,
Settings navigation, competing gain updates, overlapping Start actions
and late live-state responses using simulated IPC.

## Live endpoint changes

In `705ed1a`, `RecordingManager` matches a live device by name and role.
`AudioStreamManager` drains and replaces only that endpoint, preserving the
chosen-app tap and its original PIDs. While that tap is active, switching to
a regular output is rejected. If a switch fails, the manager attempts to
restore the previous endpoint and reports the error. Failed shutdown or
rollback triggers fatal Stop/save. `live_reconnect` covers synthetic role
collisions, scope preservation, rollback and terminal callbacks. Physical
hotplug and loopback continuity still need hardware qualification.
