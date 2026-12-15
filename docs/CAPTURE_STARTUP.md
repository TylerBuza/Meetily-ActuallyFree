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
from before a Start/Stop event.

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
