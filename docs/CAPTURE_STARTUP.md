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

The compact bar is a separate WebView. `app/minibar/page.tsx` tracks the
last mute event per source. Its mount read and 500 ms polls only update a
lane if no newer event arrived for that lane during the read. In
`tests/hooks/minibar-state.test.tsx`, an old poll used to turn both Unmute
clicks into Mute commands. The real component now sends `false` for each and
still reconciles from the next fresh snapshot using synthetic IPC.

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

### Launch ownership and readiness

`app/layout.tsx` uses `useRecordingStartup` to wait for setup status and,
when setup is complete, the pending crash report **before** mounting app
providers. Finishing onboarding leaves these checks to the reloaded page.
A rejected diagnostic read lets startup continue; an actual report requires
the dialog to finish. A slow check offers Retry after eight seconds. The
current reply remains valid until retry or teardown. Failed setup never
implies completion.

After that check the shell reads saved devices and `RecordingNotice` reads
the acknowledgement. A failed notice read or an eight-second wait shows
the notice for explicit acknowledgement. A failed or incomplete device read
offers Retry immediately; a slow one offers it after eight seconds. Start
stays disabled in both cases. A successful read may specify two explicit
nulls (system defaults). `ConfigProvider` applies that snapshot on the same
render that enables Start; newer in-memory choices override it per lane,
including an explicit default or a recovered live switch. The notice is a
reminder to obtain consent; it cannot obtain participants' consent.

The shell passes two permissions to `RecordingStateProvider`. After setup,
crash handling and notice acknowledgement, `recoveryAllowed` lets an idle
recorder [recover interrupted transcripts](RECORDING_CHECKPOINT_RECOVERY.md#recovery-dialog)
while audio settings are pending or unavailable. `startAllowed` additionally
requires the device snapshot. It gates `canStart`, `claimStart`, the tray
listener and [meeting detection](WINDOWS_MEETING_DETECTION.md). Restoring a
live native recording and manually stopping it work independently of both
permissions. `meeting-startup.test.tsx` exercises the ordering and recovery
dialog; `recording-start.test.tsx` covers preflight and the Stop/save handoff.

At `f9006f6`, the native **Start Recording** menu item reloaded `/`, discarding
idle mutes even on the recorder. The item is now start-only. `tray.rs` focuses
the main window and emits `request-recording-start`. `TrayRecordingStart`
listens once startup, device settings and acknowledgement are ready, then
checks for a pending click. Both paths use the single-use
`take_tray_recording_start` command.
Native requests expire after 60 seconds. Stop has its own menu action.

`lib/recording-launch.ts` keeps one request in the current main WebView for
tray, notification, command, group and detected-call starts. On `/` it wakes
the recorder or waits for it to mount. From another page, the destination
`/?startRecording=<token>` must match the in-memory request. Neither a URL,
an event alone nor old session flags (`autoStartRecording` and
`labsAutoStartPending`) authorize capture. The 60-second frontend window
includes the tray/detection check, navigation and preflight. An unrelated
route, a busy transition or **New recording** invalidates pending launches.
The sidebar's **New recording** and **Record for a group** open the ready
screen; explicit group Start commands elsewhere still start recording.

The detected call travels with its launch and can be withdrawn by a matching
`meeting-ended` before native dispatch. Only successful automation records
the call owner for automatic Stop. A fresh user start clears any previous
owner. The launch lifetime limits dispatch, not an already running native
command. Leaving the recorder cancels preparation, not active capture.

The recorder guards concurrent preflights synchronously. Only a native Start
holding the engine lifecycle lock owns the disabled tray state. The guard
refreshes the menu on success and every error path; a revision check on the UI
thread discards obsolete updates. A rejected frontend preflight needs no
native cleanup. `tray_start_tests` exercises request expiry, deduplication and
guard cleanup. `recording-start.test.tsx` exercises the shell listener, route
handoff, model preparation, failure/retry, both mutes and busy-state clicks
with mocked IPC. These tests do not exercise an installed OS tray.

### Short discard, retries and model errors

At `593d7df` a three-second take returned the global status to idle but left
the page's own recording flag set. The live view remained up and the next
manual or tray Start was ignored. `RecordingStateContext` now supplies
`canStart` to the card and tray and holds the synchronous `claimStart` for
the page. The page no longer maintains a second flag or its own polling loop.
The first native acknowledgement (`recording-started`, or command success
if the event is missing) starts the timer and commits live-session effects
once. Stop retires that attempt, so a delayed command reply cannot affect a
retry. An initial read recovering an existing recording also retires any
preflight. `RecordingPostProcessingProvider` receives the folder together
with `recording-stop-complete`; `useRecordingStop` consumes that metadata
before returning to idle on a short discard. Deleting the old folder does
not hold the next take's Stop guard.

Both native model-validation paths reject Start and emit a toast-only
`transcription-error` (`actionable: false`). `useModalState` presents it;
`RecordingControls` skips post-processing for this payload even if it arrives
after a retry. The transcription worker's terminal error (`actionable: true`)
is distinct. Fatal capture Stop still uses native completion and the main
provider for saving.

`tests/hooks/recording-start.test.tsx` mounts the recorder page, controls,
sidebar, tray listener, state and post-processing providers with simulated
IPC, router arrivals and time. It covers same-page manual/tray retries,
overlapping discard cleanup, delayed native checks and replies, expired or
interrupted launches, model errors across retries and a single save after
fatal Stop. `tests/lib/meeting-automation.test.ts` and
`tests/settings/whisper-language.test.tsx` cover launch ownership and cold
language preparation. These fixtures do not run Next navigation, native
meeting detection, OS notifications, hardware capture or model inference.

### Consecutive saved recordings

At `bf5fca0`, holding the first local analytics read through the next Stop
left the recorder at `stopping` with only the first save dispatched. The
350 ms navigation timer had enabled Start while the original Stop still
owned the provider's guard. `useRecordingStop` now awaits the navigation
delay after save and recovery marking, clears live state, then releases
the guard before idle. `RecordingPostProcessingProvider` ignores replays of
the last native recording ID before writing session metadata; legacy payloads
fall back to checking the folder.

The existing completion metrics are snapshotted as scalars. Local counter
operations run serially outside Stop, with one active and one waiting job
per WebView. Further metrics are dropped while both slots are occupied;
non-cancellable store IPC cannot build a backlog. Page/discard events have
their own equivalent bound. Reporting remains disabled in this fork.
`tests/hooks/recording-start.test.tsx` controls save and navigation, replays
completion events, delays then resolves or rejects the first read, rejects
a page view, and checks ordered metrics and exactly one save per take even
when the metrics queue fills. This is synthetic IPC, not a native crash
reproduction or installed-app qualification.

### Native Stop and transcript availability

At `0a15824`, rejection of `get_transcription_status` after a successful
Stop returned the UI to idle with no SQLite insert. The command registered
in `src-tauri/src/lib.rs` always returns an empty queue; there is no native
`transcription-complete` event. `audio/recording_commands.rs` already owns
the worker wait, then sends `recording-stop-complete` to the main window.
`useRecordingStop` uses its `call_api` instruction directly. With a recording
ID and turn count, it reconciles missing events from scoped native history
within 4 s, then flushes to a synchronous snapshot. Legacy completions still
allow 4 s for late WebView events. A no-save/error callback does not insert or
mark the recovery record saved. See [speaker attribution](SPEAKER_ATTRIBUTION.md)
for the history ownership and recovery contract.

The handoff authorizes saving available text, not a claim of complete
speech recognition. `RecordingPostProcessingProvider` warns separately on
the worker's `transcript-chunk-loss-detected` event. A native join failure
or ten-minute abort can still end shutdown without that event; the handoff
does not report those outcomes. `recording-start.test.tsx` exercises UI
Stop with unavailable status IPC and a buffered final line, explicit no-save
recovery retention, and a simulated chunk-loss warning with one insert.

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
