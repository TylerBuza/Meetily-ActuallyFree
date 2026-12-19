# Windows microphone and system track timing — issue #73

**Positive lag means the same sound reaches the microphone track later.**
The [original Windows v0.2.23 report](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/73)
described steps in 21 seconds and a range of about −320 to +470 ms over 55 minutes.
In the [v0.2.24 retest](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/73#issuecomment-7440492437)
the reporter played continuous sound for 1,209 seconds without pauses or device
changes. The [public CSV](https://github.com/user-attachments/files/35914497/issue73-v0.2.24-measure-track-drift.csv)
has 602 measurements and four blanks (246, 260, 622 and 1,210 s). The main
plateaus are +37.375, +29.375 and +3.375 ms. The reporter's separate 48 kHz
check resolves a brief +21.5 ms plateau between the steps near 358 and 358.5 s.
The two-second CSV alone cannot resolve that pair. The lag then stays nearly
flat for about 14 minutes. Averaging the 34 ms drop over 20 minutes would hide
the steps and suggest a misleading −28 ppm rate difference.

## Repeat the 20-minute measurement

1. Note the Windows build of Meetily and whether it captures all computer
   audio or chosen apps. Keep audio saving on and both sources unmuted.
   Play continuous, non-repeating test sound that reaches **both** tracks,
   as with the reporter's headset bleed. A tone can give several equal matches.
2. Record for **at least 20 minutes** without pausing, changing devices or
   switching capture mode. Keep the first six minutes. Stop normally and wait
   for `mic.mp4` and `system.mp4` to finish saving. For a before/after check,
   use the same setup and compare changes within each run; initial lag can vary.
3. From the repository root, run the [local comparison script](../frontend/scripts/measure-track-drift.py).
   It needs Python with NumPy, plus FFmpeg on `PATH`. In PowerShell, use a
   different CSV name for each run:

   ```powershell
   python frontend/scripts/measure-track-drift.py "C:\path\to\meeting" | Set-Content -Encoding ascii "$env:TEMP\issue73.csv"
   ```

Read `mic_lag_ms` against `start_s` in order. The script decodes both files
locally at 8 kHz and looks for a distinct match within ±500 ms in each
two-second window (0.125 ms per sample). Times refer to decoded audio.
Keep `correlation` and leave blanks unknown: weak, ambiguous or short windows
can all be blank. In the public CSV, 258 and 262 s bracket the first step;
the blank at 260 s cannot date it or establish a dropout.

Compare groups of valid windows on either side of a suspected jump. A lasting
step differs from a steady slope across several uninterrupted intervals.
For scale, a constant 100 ppm difference would change lag by about 6 ms
**every minute**. A single noisy window is insufficient evidence for either.

For a follow-up, the build, duration, capture mode, any interruptions and
numeric CSV or plateau ranges are enough. No install logs, endpoint names,
recordings or transcripts are needed. File lengths alone can agree even when
shared sounds move. The CSV measures relative timing; it cannot identify the
source that moved or prove packet loss.

## Where a scheduling delay can change the saved tracks

Windows CPAL 0.15.3 uses the performance counter (QPC) for two different times:
[GetBuffer](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudiocaptureclient-getbuffer)
dates the first sample, and [GetPosition](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/nf-audioclient-iaudioclock-getposition)
dates the callback. Their difference already includes time in the driver.
At `e103599`, `audio/stream.rs` subtracted that age from a **later** read of
active recording time. Any delay between the callback stamp and that read
shifted the calculated block end by the same amount.

`AudioMixerRingBuffer` normally counts samples. A delay can persist when it
triggers a new time anchor or coincides with a real gap: the mixer places
the returning block too late and counts subsequent samples from there. With
complete, matched streams an isolated 8 ms delay alone stays below the mixer's
gap thresholds. See [callback continuity](AUDIO_CALLBACK_CONTINUITY.md) for the
100 ms gap rule, empty-source recovery and bounded wait.

`capture_worker.rs::wasapi_callback_time` keeps one previous callback stamp
and active `Duration` per Windows CPAL microphone or all-computer loopback.
`RecordingState::active_elapsed` supplies the same pause-aware clock used for
Stop. Both of these are upper bounds on active time at the callback:

- The clock read in Meetily, taken after WASAPI supplied the stamp.
- The previous bound plus the interval between WASAPI callback stamps.
  [Windows `Instant`](https://doc.rust-lang.org/std/time/struct.Instant.html#underlying-system-calls)
  uses QPC too. A pause can only shorten the active interval.

Use the earlier bound, then apply the existing first-sample age and block
duration in `capture_end_seconds`. A new stream, a callback during pause, or
an unusable callback interval clears or replaces the prior bound. An idle
loopback spanning a pause still uses the smaller active time. The first read
can itself be late. There is no retroactive movement of emitted samples.

`75662c91` keeps the nonblocking `try_send` into the existing 256-block queue
per stream. DSP stays on the worker. Capture-time mute, source labels, sample-count
mixing, worker and resampler drain, independent VAD inputs, checkpoint formats
and recovery are unchanged. Windows chosen-app loopback has its own clock in
`capture/per_app.rs`; the CPAL microphone still uses the correction.

## Synthetic qualification

`audio/track_drift_tests.rs` replays 1,209 seconds at the measurement script's
8 kHz resolution. It interleaves 8 ms mic and 10 ms system packets by arrival,
including 200 ms mic driver stalls followed by bursts. Distinct signed markers
check both tracks through 1,208 s, including between the two close events.

- With every packet present, application delays of 120, 128 and 146 ms after
  the system callback stamp changed mic lag from +37.375 to −82.625, −90.625
  and −108.625 ms before the fix. Lag stays +37.375 ms now, with no mixer
  padding or discarded samples. With delays of 134, 110 and 129 ms, the
  earlier code also discarded 192 system samples on the second stall; all
  survive now.
- Separately, omit 200 ms of system input before 260.5, 358 and 358.5 s.
  Delay the first read after each gap by **8, 16 and 34 ms**, respectively.
  The old lag was +37.375 → +29.375 → +21.375 → +3.375 ms. Now it stays
  +37.375 ms; the mixer inserts 4,800 samples of silence for the real gaps
  (previously 5,072) and discards none. Both gaps and delays are test inputs.
- Independent mic clocks at ±100 ppm yield +157.375 and −82.625 ms at 1,200 s.
  Real sample-rate error remains visible. The correction performs no clock
  rate estimation, sample trimming or adaptive resampling.

An isolated Windows harness also sent generated noise through `AudioCapture`,
the pipeline, `RecordingSaver` and FFmpeg `N-124279-g0f6ba39122-20260430`.
Device callbacks, preferences, Tauri and inference were simulated. In the
1,209-second gap case at 48 kHz, the mic input lagged by 1,315 frames and the
mic limiter added a fixed 479 frames. Before correction, GCC-PHAT with
200 ms windows around the closely spaced events resolved all four plateaus
(1,794 → 1,410 → 1,026 → 162 frames).
Afterwards **all 605 full two-second windows** measured +1,794 frames at
48 kHz and +37.375 ms with `frontend/scripts/measure-track-drift.py`.

The decoded sources each contained 72,832 extra frames over the original
1,209 seconds. System lag against the generated stimulus grew from 1,024
frames at 4 s to 72,704 at 1,204 s. This common AAC priming/padding effect
across 30-second checkpoints ([#60](https://github.com/TylerBuza/Meetily-ActuallyFree/pull/60))
can affect playback versus transcript time while leaving inter-track lag
constant. Separate 66-second runs covered 16 and 44.1 kHz resampling and a
failed mixed-file publication followed by [recovery](RECORDING_CHECKPOINT_RECOVERY.md).
Normal Stop and recovery both preserved +37.375 ms across three checkpoints.

The isolated harness for `75662c91` passed 89 in-tree tests plus three additional
saved-file replays. Integrated Windows regression filters, from the root with
native prerequisites:

```text
cargo test -p meetily --lib --no-default-features -- audio::pipeline::track_drift_tests audio::capture_worker::tests audio::stream::queue_timing_tests audio::stream::live_reconnect_tests audio::pipeline::ring_buffer_tests audio::recording_state::tests audio::incremental_saver::tests audio::recording_saver::tests --test-threads=1
```

### Opt-in offline counterexamples

These two ignored tests use simulated clocks and packets. They require no
endpoints, recordings or models. With native test prerequisites and cached
dependencies, run only these two tests from the root:

```text
cargo test --offline --locked -p meetily --lib --no-default-features -- --ignored --exact audio::capture_worker::tests::issue_73_slow_clock_and_frame_loss_can_share_cpal_timestamps audio::pipeline::track_drift_tests::issue_73_upstream_mic_loss_can_reproduce_lag_steps --test-threads=1
```

The clock test also runs with just the Rust toolchain (PowerShell):

```powershell
rustc --edition=2021 --test frontend/src-tauri/src/audio/capture_worker.rs -o "$env:TEMP\meetily-73-clock.exe"
& "$env:TEMP\meetily-73-clock.exe" --ignored --exact tests::issue_73_slow_clock_and_frame_loss_can_share_cpal_timestamps
```

- **Steps:** omit 8, 8 and 18 ms of mic input near the three events, upstream
  of the app queue. With matched clocks, no late system reads and no mixer
  continuity events, the 1,209-second replay still gives +37.375 → +29.375 →
  +21.375 → +3.375 ms. Stop fills the shorter tail, so output lengths agree.
  Neither this loss pattern nor the earlier gap-and-delay test establishes
  what happened on the reporter's PC.
- **Slope:** compare a continuous −100 ppm clock with a nominal clock losing
  one frame per 9,999 delivered. Both deliver 119,988 nominal 10 ms packets
  over 1,200 s. Only the second has gaps in its frame positions: 1,920, 5,292
  or 5,760 skipped frames at 16, 44.1 or 48 kHz respectively (120 ms each).
  Exact first-frame times differ. With the slow clock's estimate rounded to
  the nearest nominal frame before conversion to 100 ns units, **every**
  first-frame timestamp matches. Both allow the same callback times, 200 ms
  stalls, bursts and 128 ms late reads. This rounding models bounded
  uncertainty; WASAPI's timestamp units do not guarantee accuracy.

## Limits of adaptive correction

The mixer still has a finite waiting budget. In a separate 55-minute replay
with uninterrupted delivery, ±100 ppm mic clocks reached +367.250 and
−292.500 ms at 3,299 s. Adding 200 ms driver stalls to the slower mic
exhausted the allowance at 2,424.45 s. The mixer emitted 50 ms of silence,
then returned to wall time for a total 1,939 padded frames at 8 kHz
(+242.375 ms) on both `e103599` and `75662c91`. A callback clock correction
cannot undo silence already emitted or reconcile indefinitely diverging
device rates.

An offline trial used the production mixer, Rubato 0.15.0 and known synthetic
frame positions and first-frame times. Adjusting future samples after 90 s
left about ±9 ms of the ±120 ms drift at 1,200 s, or 18 ms for clocks 200 ppm
apart. That initial offset persists. Seeding the mixer with a +9 or −9 ms
source offset before a simulated 200 ms gap yielded 191 or 209 ms of padding
respectively.

Changing only Rubato's ratio broke `CaptureResampler`'s fixed frame accounting.
Over 1,209 s at 44.1 kHz, the −100 ppm case ended 5,372 output frames short
of the varying-ratio target. The +100 ppm case produced surplus zeros at Stop.
At 48 kHz, normally a bypass, a trial 512-frame sinc converter withheld the
first packet and held up to 12.7 ms with 480-frame packets. Any future trial
must account for fractional frames, emitted timestamps and bounded drain across
rate changes. These experiments ran outside the checkout. The app performs
no automatic rate correction or retrospective alignment.

## Evidence a future driver probe would need

The workspace's CPAL 0.15.3 WASAPI `process_input` passes `None` for device
position in `GetBuffer` and omits the returned [buffer flags](https://learn.microsoft.com/en-us/windows/win32/api/audioclient/ne-audioclient-_audclnt_bufferflags)
from `InputCallbackInfo`. A separate `GetPosition` reading cannot recover
that packet's first-frame position. There is no such probe in this change.
The existing [hardware transport check](AUDIO_CALLBACK_CONTINUITY.md#opt-in-windows-hardware-capture-check)
is limited to 900 seconds and cannot qualify this 20-minute comparison.

For each source, verify the negotiated rate and channel count. Obtain the frame
count, first-frame device position, QPC and flags **from the same packet** and
check that position units match the stream's frames. Keep any future measurement
opt-in, numeric and bounded, with no extra waits in the callback.

- **Scheduling jitter:** late callbacks followed by a burst can still have
  contiguous positions and regular first-frame times. Compare capture age
  and the delay from the callback stamp to the app clock read separately.
- **Gaps:** check whether the next position advances by the previous packet's
  frame count. A break or `DATA_DISCONTINUITY` invalidates a continuous rate
  estimate. A flag or timestamp jump alone gives no missing-frame count.
  Separate driver gaps from mixer padding/discards and [confirmed queue drops](OPEN_REPORTS_AND_UPSTREAM_2026_11.md#what-the-timing-experiments-establish).
  v0.2.24 already fills reported queue losses up to 100 ms before resampling.
  App-inserted silence supplies no device timing.
- **Sustained rate error:** compare position deltas per QPC second with each
  source's nominal rate over multiple independent, contiguous intervals.
  Require a consistent relative difference outside measured timestamp
  uncertainty. For example, ±2.5 ms per timestamp could produce about 111 ppm
  of apparent relative drift over 90 s. Leave the rate unknown if uncertainty
  is unbounded or the interval includes zero relative drift.
- **Invalid intervals:** reject missing, non-advancing or `TIMESTAMP_ERROR` timestamps.
  Restart after loss, pause (even without callbacks), reconnect, replacement
  or rollback. Muted or silent packets can carry valid timing; idle loopback
  without packets cannot. Chosen-app capture requests neither position nor
  QPC, and its multi-app mixer runs on a software tick.

Physical clocks, real inference load and the reporter's cause remain unverified.
