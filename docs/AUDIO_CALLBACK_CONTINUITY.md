# Recording callback continuity — issue #40

For the first block of a new session, see [Capture startup](CAPTURE_STARTUP.md).

## Windows/shared-mixer follow-up — issue #42 (2026-10-01)

Fernando also reported v0.2.18 Windows 11 microphone gaps: exact digital silence
in roughly 10–40 ms multiples, worsening during an 8:38 recording. The file
measurements alone do not distinguish capture loss from mixer padding.

A ten-minute synthetic replay delivers every block from both sources, but varies
arrival order with 100 ppm clock skew and recurrent scheduling stalls after two
minutes. It reproduces lost microphone samples in v0.2.18. The v0.2.20 recovery
change preserves the mic in some cases but loses system samples with 80 ms mic
stalls. Thus the published Mac preview does not qualify this shared-mixer case.

The follow-up corrects these paths:

- `AudioMixerRingBuffer::can_mix` uses the existing 400 ms waiting allowance
  instead of padding once the other source has only two 50 ms windows. A whole
  output window must be past that allowance before missing input becomes silence.
  When both sources are ready, mixing still proceeds immediately. Delayed-source
  waiting can add up to 400 ms to VAD/recording delivery.
- `add_samples` no longer discards the oldest samples before the consumer has a
  chance to drain them. That discard also moved surviving samples to incorrect
  timeline positions. The pipeline drains after each add: retained queues stay
  below the allowance plus one window (450 ms at production settings), with a
  temporary extra incoming callback. A genuinely absent source still produces
  silence and cannot stall output indefinitely.
- Per-mixer local counters report padded and discarded-late sample totals for
  both sources at a bounded logging frequency. These logs contain no audio/text
  and are not remote telemetry. The diagnostic input counter is instance-owned
  rather than a shared mutable static.
- Windows CPAL microphone processing now uses the same 256-block worker as
  macOS. Resampling, filtering, normalization and pipeline delivery run off the
  capture thread. Stream Stop pauses capture and explicitly closes/drains the
  worker before pipeline shutdown, with the existing two-second wait bound.
- CPAL callback metadata maps first-sample capture age to recording-relative
  **block-end seconds** before DSP. WASAPI's packet QPC timestamp therefore
  preserves when delayed driver packets were captured, rather than when DSP
  finished. Both CPAL mic and system paths use this mapping on Windows/macOS;
  per-app loopback and the separate Core Audio tap retain their existing clocks.
  An unavailable/invalid age falls back to callback time. Capture-time mute is
  retained with queued mic blocks, and callbacks received while paused are skipped.

Regressions use synthetic data, not private speech: both sources are checked for
every sample in order over ten minutes, with either source delayed, capture or
delivery timestamps, 80 ms stalls, 100 ppm drift, drift plus 40 ms stalls, and
drift plus 320 ms stalls. Capture-timed complete streams must gain no silence.
Additional cases cover oversized callbacks, bounded missing-source output, late
data after the waiting deadline, true gaps, jitter, driver backlog timestamp
mapping, and muted blocks processed after unmute. All 21 pipeline regressions
passed on Windows; the pre-fix new replay failed on system sample loss. The full
Windows native CPU suite passed 367 tests with nine opt-in model/audio-dependent
tests ignored. No real speech-model or physical microphone test ran.

Apple Silicon candidate `36901769206` at `854771d` also passed: six capture-worker
tests, all 21 pipeline tests, bundle/dependency/signature checks and repeated app
launch. Frontend CI `36901770954` passed. The candidate retains internal version
0.2.20 but is not the immutable `v0.2.20-macos` release asset; no replacement or
new release was published for this follow-up.

Limits: delivery-only timestamps remain a heuristic; the mixer cannot recover
audio the driver never delivered or replace silence already emitted after the
bounded wait. Adaptive resampling for indefinite independent-device clock drift
is not implemented. Physical sustained recording under inference load, Windows
installer qualification, and reporter-device confirmation are still required.
The Windows v0.2.20 release includes this follow-up and the subsequent hardware
corrections below; the existing v0.2.20-macos preview predates them. See
[RELEASE_V0220_QUALIFICATION.md](RELEASE_V0220_QUALIFICATION.md).

### Opt-in Windows hardware capture check

`audio/hardware_qualification.rs` is an ignored native test included under
`audio::pipeline::hardware_qualification`. It opens explicitly named Windows
CPAL microphone/output endpoints, plays a quiet generated tone, and runs the
production mic worker/DSP and dual-VAD pipeline. A test-only input tap and
retained-track sink compare counts and ordered nonzero-sample digests without
writing audio, transcripts, meetings, or preferences. The ASR queue is drained
without invoking a transcription model. It also measures native stream Stop
and complete pipeline shutdown.

Run from `frontend/src-tauri` with the normal Windows Rust/native prerequisites:

```powershell
$env:MEETILY_HW_MIC = 'Exact microphone endpoint name'
$env:MEETILY_HW_OUTPUT = 'Exact output endpoint name'
$env:MEETILY_HW_SECONDS = '660'
cargo test --release -p meetily --lib physical_windows_capture_continuity --no-default-features -- --ignored --nocapture --test-threads=1
```

The test accepts 3–900 seconds and currently requires an f32 output endpoint.
It checks that each source delivers at least 95% of its nominal sample count,
that no captured nonzero sample changes or disappears before retained-track
output, that output lengths agree, and that native stream shutdown stays below
three seconds. It reports capture timestamp gaps, sample counts, peaks, VAD turn
counts, and shutdown times. These are native capture/mixer checks, not a test of
FFmpeg file saving, installed WebView Stop, or live ASR under inference load.
A silent/muted microphone can pass the transport check but cannot qualify
microphone speech retention; check the reported microphone peak/nonzero count.

The initial three-second G733 probe passed on Windows with 44.1 → 48 kHz system
resampling and 47 ms native Stop (50 ms complete pipeline shutdown). The mic
provided only zero samples, so that probe established no speech retention.

The first 660-second hardware soak failed: after a roughly one-second capture
interruption, a timeline reset discarded 958 nonzero system samples. Its original
Stop timer also took 14.8 seconds (including test-tone teardown). This blocked
release and led to another correction:

- The pipeline now preflights timeline resets and saves both pending source tails
  through the normal retained-track/VAD path before changing the mixer origin.
  A production-pipeline regression reproduced the old loss and now passes.
- Windows system capture, as well as mic capture, now hands DSP to its own
  bounded worker. An accepting gate closes before Stop so callbacks stop adding
  work while WASAPI tears down.
- Windows native stream disposal runs on an owned cleanup thread with a
  three-second caller deadline per stream. Native cleanup can outlive that wait;
  further CPAL/per-app capture is blocked until cleanup finishes. Completion,
  timeout, panic, and restart-guard release have synthetic regressions. Worker
  drain retains its separate two-second limit; timeout/failure is returned to
  the recording manager and logged while its final-save path continues.
- The hardware test now times mic Stop, system Stop, and fixture-tone disposal
  separately.

The corrected 660-second release-mode G733 soak **passed**: all 31,680,015
nonzero system samples survived the production pipeline in order with an equal
digest. Mic capture delivered 31,687,200 zero samples; this was explicitly a
capture-only test, not microphone speech qualification. Maximum observed capture
gaps were 8.53 ms (mic) and 11.37 ms (system). Native Stop took 35 ms (mic 20 ms,
system 15 ms); fixture tone disposal took 46 ms and complete teardown 94 ms.
No audio was saved or uploaded and ASR was not invoked. The full native suite
passed 370 tests, with ten opt-in tests ignored in that ordinary invocation; this
hardware test was then run explicitly. The new total includes eight worker and
22 pipeline regressions.

## macOS microphone callback — issue #42 (unqualified)

### Follow-up after v0.2.19-macos (2026-10-01)

The reporter observed clear microphone checkpoint audio in one meeting, but
Stop hung and several intervals of live transcription were missing. A later
meeting only retained the first few seconds of microphone audio. This is not
confirmation that #42 is fixed.

The v0.2.19 worker waited for channel disconnection before exiting. CPAL 0.15.3's
macOS `add_disconnect_listener` retains a cloned stream in a listener owned by
that stream; dropping the public stream need not release its callback/sender.
Consequently `worker.join()` could wait forever even with an empty audio queue.

`audio/capture_worker.rs` now owns an explicit close signal. After capture is
paused, it drains accepted blocks and exits when the queue is empty, independent
of callback ownership. Receive waits check close every 20 ms. The caller allows
two seconds for processing, reports timeout/panic through the existing Stop
error/final-save path, and cancels pending work on timeout. A native DSP call
already in progress cannot be forcibly interrupted; it may finish after timeout.
Dropping the worker during stream creation/play failure also cancels its queue.
The existing 256-block capacity, callback timestamps and source labels remain.

Five tests compile the actual std-only worker module directly with `rustc --test`
on Windows: retained callback plus ordered audio/timestamp drain, blocked DSP
with bounded Stop, full-queue nonblocking send, DSP panic reporting, and early
owner drop. All passed using synthetic blocks and synchronization gates; no
recording, speech model, or Mac device was used. The Windows native audio suite
also compiled with the existing LLVM 18 helper: 143 tests passed, three opt-in
tests were ignored, and the new short-loss regression exposed an initial recovery
alignment error. After correcting it, all 17 pipeline regressions passed,
including jitter/drift preservation and both new recovery cases. No private
recording or real-microphone capture was used. This follow-up is not part of the
published v0.2.19 preview.

Apple Silicon candidate run `36872151061` at `8bf63ec` subsequently passed the
five capture-worker tests, all 17 pipeline tests, native build, bundle checks,
and repeated app launch. Frontend CI `36872130895` also passed. The artifact is
a test build with internal version 0.2.19, **not** the DMG published under
`v0.2.19-macos`; it does not change that immutable release. These are synthetic
regressions and CI launch checks, not physical mic capture or ASR accuracy tests.

There is also a source-clock recovery bug: after a short loss below the 100 ms
callback-gap threshold, the mixer may already have emitted silence past the
source's sample counter. Continuous resumed callbacks can then be trimmed
forever as stale. An empty source which has missed a full mixing window (50 ms
by default), or whose sample counter is behind emitted audio, now reanchors only
when its callback timestamp reaches un-emitted audio. Old
queued samples still get discarded; normal callback jitter still uses sample
counting. Regressions cover an 80 ms mic loss with a continuing system track,
and stale queued frames followed by a fresh frame. This affects source tracks,
mixed playback, and the VAD input without changing transcript text or labels.

The Mac build workflow now gates artifacts on the capture-worker and pipeline
regressions. Reporter-device confirmation is still needed. Audio present in
checkpoints but absent from text must also be investigated in VAD, ASR, or
transcript delivery; neither correction proves that those particular gaps are
resolved. The reporter's app log around onset/Stop, selected microphone and
transcription model, and macOS version would distinguish the remaining paths.

### v0.2.19 capture handoff

The macOS microphone is a CPAL input stream, **not** the CoreAudio system-audio
tap mentioned in the issue attachment. CPAL used to perform resampling,
normalization, and pipeline delivery synchronously in the device callback.
It now copies each microphone block and its recording-relative callback timestamp
into a bounded 256-block queue. A dedicated native worker owns the existing
stateful DSP and pipeline send. On stop, capture is paused and the worker drains
accepted blocks before recording state and the pipeline are stopped. System
audio and non-macOS CPAL paths are unchanged. Queue exhaustion drops blocks
instead of blocking the device thread; the worker reports the first overflow
and logs that audio was lost. The queue is bounded by blocks, not by bytes, so
device buffer size also determines the maximum buffered time and memory.

A synthetic regression has been added for deferred processing's callback
timestamp, but native tests did not run locally: the Windows `cargo check`
stops in the existing `whisper-rs` generated bindings before compiling this
crate. The regression does not reproduce several-minute distortion or
establish that this change fixes the reporter's device. Physical macOS mic/system capture
with live inference, pause/stop, and saved-track playback is still required.
The attached CoreAudio `should_terminate`/`poll_next` hypothesis concerns the
separate system-audio stream. That path now drops samples rather than permanently
terminating after ten full callbacks, and rechecks the ring buffer after waker
registration so a push during registration cannot strand the consumer. This
prevents a system-tap stall from stopping the entire meeting, but is **not** a
verified explanation for distortion on the microphone track.

## Report and reproduction

[@fernandog's report](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/40)
identified speech-dependent broadband artifacts at 480-sample wired-microphone
and 384-sample Bluetooth capture boundaries. The report concerns the saved
microphone/mixed files, not merely the preview player.

`useMeetingAudio.ts` streams the saved file through an HTML audio element. The
native mixer previously positioned **every** block from a callback-delivery
timestamp. That clock jitters relative to the device sample clock. Sub-millisecond
timing differences therefore caused zero insertion or sample deletion inside a
continuous waveform, before both source-track persistence and live VAD.

A regression supplies continuous synthetic sine samples in the reported block
sizes with opposing ±0.3 ms microphone/system callback jitter. It failed on the
old implementation at the 480-sample microphone case. With the correction, both
tracks preserve every input sample at both block sizes.

## Timing ownership

`audio/pipeline.rs::AudioMixerRingBuffer` owns one `SourceSampleClock` per source.
Each clock tracks a next-sample index relative to the shared mixer origin and
the last callback-end timestamp in recording-relative seconds.

- First input anchors the source to recording time, preserving late-source
  startup alignment. Subsequent continuous blocks advance by their sample count.
- Only a callback-free interval greater than 100 ms reanchors a returning source
  to wall time. This matches the default two-window missing-source allowance.
  Normal jitter and gradual delivery-clock drift do not splice the waveform.
- Already-emitted silence cannot be replaced: a genuinely late block's elapsed
  prefix is still trimmed, but its sample clock advances by the original length.
- Existing bounded buffering, source zero-padding, and large-gap reset behavior
  remain. A large shared timeline reset now also clears both source clocks.
- Empty/mixed inputs do not advance source clocks. Muted source callbacks still
  supply aligned zeros. Device provenance, ASR/diarizer selection, capture-worker
  ownership, gain, and saved-file formats are unchanged.

This adds constant-size clock state; no new worker, queue, inference, or blocking
capture operation is introduced.

## Qualification and remaining limits

Fourteen mixer tests passed, including bit-for-bit jittered-block preservation,
one minute of simulated gradual clock drift, a real 200 ms source gap followed
by jittered resumption, late-source startup, equal-length tails, bounded large
gaps, mute behavior, and gain handling. The complete native CPU suite subsequently
passed **350 tests**, with **nine opt-in tests ignored**. These new continuity
tests use synthetic samples, not real microphones or speech recognition.

The UI progress change was independently exercised in browser preview: enhancing
had no dialog/backdrop, body pointer events were enabled, an actual mouse click
opened About behind the progress card, and the transcription-start call count
stayed at one. The frontend suite passed **126 tests in 22 isolated invocations**;
production build and type checking passed.

The 100 ms gap decision is a delivery-time heuristic, not hardware timestamp
recovery. Severe scheduling stalls can still look like missing capture. There is
no adaptive resampling to compensate long-run oscillator drift between devices;
this correction prioritizes preserving continuous samples over repeatedly
cutting them to fit wall time. Hardware testing on the reporter's wired/Bluetooth
devices and sustained two-source load remains separate qualification.

Existing damaged recordings are not rewritten: deleted samples cannot be
reconstructed by changing playback. The correction applies to newly captured
audio. Private recordings, diagnostic output, and fixtures stay outside Git.

## Installed release-candidate check

The final CPU/Vulkan/CUDA v0.2.18 Windows payload was built and passed
`verify-windows-release.mjs` (updater signatures, hashes, runtime files, and
bootstrapper payload). After backing up the existing install and native/WebView
data, the installed CUDA executable matched the packaged SHA-256. Startup IPC
confirmed v0.2.18, completed onboarding, selected/available Nemotron, and a ready
workspace. The app exited cleanly through native IPC and reopened without debug
flags after the check.

SQLite integrity passed. Eight meetings, 157 transcript rows, four people, seven
person-speaker links, model hashes, and preference values were preserved. This
is local installation/startup qualification, not a new microphone capture test.
The reporter's devices remain untested here. v0.2.18 is prepared as a draft;
publication is separate from this verified local installation.

## Output mute before asynchronous capture queues

The startup and live controls set the same `RecordingState` flag (see
[Capture startup](CAPTURE_STARTUP.md)). Checking only when a queue drains is
too late: unmuting can expose earlier packets. Use silence of the same length
at capture and keep `AudioCapture`'s current-mute checks on delivery.

On macOS both the global and selected-app recording taps pass the session to
`CoreAudioCapture::stream_with_state` before device start. `capture/tap_queue.rs`
checks output mute once per IO packet and pushes zeros directly into the same
131,072-sample mono ring. This also protects partial 1,024-sample batches in
`stream.rs`. The independent permission probe uses `stream()` without a session.

In a synthetic replay of the `b32023b` queue and batch code, a 384-sample muted
packet followed by 640 audible samples exposed **384/384** muted samples at
48 kHz after unmute. Native filter `queued_system_mute` checks the actual ring
with startup and live mutes, a partially consumed packet, audible suffixes,
pressure and the probe path.

On Windows `capture/per_app.rs::read_loopback_packet` checks mute on each
successful WASAPI packet read, before conversion. Muted and driver-silent
packets leave the same reusable interleaved buffer filled with zeros. A single
running target feeds `AudioCapture` directly. With multiple targets the zeros
enter the existing per-app queues before the 10 ms mixer tick. The new mute
check adds one atomic read per packet, no extra queue, lock or worker.

In the same pre-fix replay, two startup-muted stereo packets (0.125 and 0.5)
drained after unmute yielded **480/480** nonzero mono frames at 0.625. On
Windows `queued_system_mute` also exercises packet preparation, both queues,
mixing and `AudioCapture`: 480 silent startup frames, 137 audible frames then
343 silent ones, different mute decisions across apps in one tick, and a
mute arriving after capture.

These synthetic tests ran in an isolated Windows Rust harness. A focused
`aarch64-apple-darwin` type check included the recording tap and stream creation
with the pinned cidre Rust bindings. This does not qualify Apple linking or
physical capture. Mute is sampled per callback, not retroactively from timestamps
for audio still buffered in the OS. Pause and queue-overflow policy are separate.

## Non-CPAL producers during Stop

The Stop claim also precedes the normal shutdown of the Windows process
loopback and macOS recording taps. In `capture/per_app.rs` the process reader
checks before each `GetBuffer`, including after the event wait. An acquired
packet finishes normally. The separate mixer keeps its existing stop flag:
it can consume queued packets, including actual silence, without generating
empty ticks during slow teardown. Setting that flag at the initial claim
would stop the mixer before its readers.

In `capture/tap_queue.rs` a recording tap reports end of input on the first
packet after Stop. A permission probe stays independent. `capture/core_audio.rs`
uses its existing wake path; the poller empties the ring before EOF and the
task in `stream.rs` delivers its partial batch without a fatal disconnect.
The callback does not wait for a drain. This adds no shutdown wait: a stalled
tap, the existing task abort or final mixer teardown can still cut short a
backlog that has not reached `AudioCapture`.

In controlled replays, Stop during the Windows event wait or between two
packet reads admitted 1,440 late stereo frames before the guards, zero after;
the 480 accepted frames remained. The host-simulated Apple callback and
poller kept all 384 accepted samples and rejected all 640 late ones, including
when the reader needed waking. Native filter `queued_system_mute` covers the
ring, partial batch, probe and mixer. These checks use synthetic packets,
not physical devices or Apple native bindings.

## Live device switches and reconnects

`RecordingManager::attempt_device_reconnect` matches both endpoint name and
input/output role. `AudioStreamManager::replace_endpoint` replaces only that
lane. A microphone switch keeps the original chosen-app tap and resolved PIDs;
an output switch cannot turn that tap into all-computer audio.

`useLiveDeviceSwitch` sends one mic request at a time and retains only the
newest waiting mic choice. In the rapid A → B → C picker replay, a missing C
or rollback to B previously left the UI and preference on A. Now B's success
updates both before C is attempted; Stop retires the queued choice. The
output lane can still issue a request while the mic reply is outstanding.

In `stream.rs` a live error and retirement compete for the same stream. Stop
claims `IS_STOPPING` **before** waiting for the manager mutex. Reconnect can
still hold that mutex during discovery, teardown or open. It rechecks the
claim at each boundary, including CPAL build/play, rollback and publication.
An in-flight native call can finish; a handle returned after cancellation
goes through bounded cleanup. New CPAL packets and disconnects cannot enter
the pipeline after observing the claim. `RecordingState` stays live until
the Stop owner drains accepted worker blocks and resampler tails.

An isolated command replay held discovery, old teardown, configuration, build
or play across Stop on both the replacement and rollback paths. At `27f5288`
the command returned an error but still installed an endpoint in nine such
interleavings. Now no later open, play or installation follows the claim.
A tenth replay delivered a mic disconnect after Stop claimed discovery:
the mic tail at pipeline input went from **0/960** to **960/960** frames.
`live_reconnect_tests::stop_claim_` exercises cancellation while recording
state is still active, including both lanes and failed rollback.

A disconnect during CPAL open fails that attempt; a listener retained after
failure or replacement cannot stop a later stream. If the old endpoint cannot
shut down, or neither the new nor the previous microphone opens, the manager
drains the other lane through normal Stop before `report_error` closes
pipeline input and schedules final save.
Existing worker and Windows native timeouts still apply; a timeout can cost
queued audio.

The `live_reconnect` regressions ran with synthetic endpoints in an isolated
Windows Rust harness. Before the lifecycle fix, a retired microphone disconnect
stopped its replacement and a failed switch lost the final 20 ms on the other
lane. The replay now delivers all 960 resampled frames before the fatal callback.
It also checks active errors, rollback, retry rejection and cleanup failures.
Physical switching, device-driver timing and saved-file playback remain untested.

On Windows, CPAL 0.15.3 `play()` queues a command; the WASAPI thread calls
`IAudioClient::Start` later. A replacement microphone (including rollback)
stays in the opening state until its first nonempty packet, even if every
sample is zero. The callback signals before pause/mute processing. An error or
two seconds without confirmation sends the attempt through bounded Stop and
rollback. The `live_reconnect_tests::wasapi_` cases cover delayed errors, a
silent microphone, and idle loopback. Before the fix the delayed error published
the failed mic and lost 960/960 retained frames; the replay now preserves them.

### Windows output switches

A healthy Windows render loopback can deliver **no** packets until playback.
CPAL exposes no positive `Start` acknowledgement in that case. In a synthetic
replay at `ba2d0ce`, the named output picker got `true` before the WASAPI error.
Both a delayed Start failure and a rejected switch followed by a delayed
rollback failure closed the pipeline and lost **960/960** buffered microphone
frames. Quiet success delivered all 960, despite the identical initial reply.

`RecordingControls` → `RecordingVoiceLane` → `AudioDeviceCard` radios invoke
`attempt_device_reconnect` even while paused. `useLiveDeviceSwitch` lives in
`ConfigProvider` across page navigation. It subscribes before reading
`get_reconnection_status` for the session ID, last request number and current
output attempt. The command takes `deviceName`, `deviceType`, `sessionId` and
`requestId`. The manager rejects superseded requests per lane. A missing
endpoint still returns `false` without changing streams. Microphones and
non-Windows endpoints still return `true` on success. A Windows output attempt
returns `{session_id, attempt_id, device_name, restoring, status}`:

- `pending`: the old producer has drained and the new one is installed but has
  not produced a nonempty packet. The mixer reserves the lane. No timer, command
  or manager lock waits for audio. A quiet rollback is also pending.
- `confirmed`: the first nonempty packet, including all zeros, arrived before
  pause/mute processing. Only a confirmed new choice updates the next recording's
  preference. A confirmed rollback identifies the previous output instead.
  A subsequent live stream error retains its terminal behavior.
- `failed`: a pre-confirmation error disables the mixer lane while keeping the
  microphone and pipeline open. The failed endpoint remains owned for bounded
  cleanup on Retry or Stop, never as an implicit rollback target. If neither
  open succeeds synchronously, a surviving microphone continues likewise.
  Losing the last source is terminal. Chosen-app capture cannot switch to an
  output, and a delayed failure never initiates another capture.

The callback changes its own atomic phase and uses a capacity-one wakeup. A
session forwarder reads the current attempt, updates the Windows route monitor
only for confirmed outputs and emits `recording-output-changed` to the main
window. Failure shows a toast and a persistent Retry action on the recorder.
Compact mode hides that window. Output loss and route warnings send
`notificationType: 'RecordingWarning'` through `show_simple_notification`,
with the existing consent, permission and Do Not Disturb checks. The warning
describes only the lost output: the mic may be muted or paused.

Windows binds the click behavior when building each toast. A warning has no
Start button; clicking it only focuses the main window, even after Stop.
Only `MeetingDetected` can emit `start-recording-from-notification` on a
button or body click. `notifications::native_windows::tests` checks both
intents. A synthetic replay through the native callback and `layout.tsx`
previously launched twice for a stale warning (body and `start_recording`);
now neither launches, while both still work for meeting detection. This
exercises dispatch with a fake WinRT surface, not OS notification delivery.

Retirement gates both streams before Stop drains workers. Native ownership
checks and the picker reject stale callbacks, notifications and replies.

On main-window reload the provider reconciles the snapshot with the newest
buffered event **before** applying a terminal result. A matching Stop invalidates
both. One `sessionStorage` receipt (session and attempt numbers only) prevents
repeat warnings or writes across reloads without hiding Retry. Confirmation
is acknowledged after the preference write succeeds. Without session storage,
deduplication is limited to the mounted provider.

`ConfigProvider` alone hydrates devices for `useRecordingStart`. Its initial
read fills only untouched lanes: an explicit default (`null`) is a choice.
`RecordingSettings` reads the same record for its own form only. Previously
a delayed Settings read could pass A to the next Start even after B was
saved. The picker tests delay reads across recovery, save and navigation,
then check the Start IPC arguments. A failed write leaves the choice in
memory for this window; a still-live confirmed output can retry on reload.

The isolated Windows Rust replay now delivers **960/960** mic frames in all
four cases (replacement or rollback, quiet or delayed failure). Native filter
`live_reconnect` covers the lifecycle, zero-filled confirmation, synchronous
failures, retry, loss of the last source and Stop. Run
`bun test tests/hooks/live-device-switch.test.tsx` separately from `frontend/`
for the real picker and preference handler with mocked Tauri IPC. These are
synthetic checks, not driver, speaker playback, or saved-file qualification.
Initial recording startup still uses its existing open/error policy. Silence
alone cannot distinguish an idle stream from a driver that never reports back.
