# Windows microphone and system track timing — issue #73

**Positive lag means the same sound reaches the microphone track later.**
In the [Windows v0.2.24 retest](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/73#issuecomment-7440492437)
the reporter played continuous sound for 1,209 seconds without pauses or device
changes. The public CSV contains 602 measured two-second windows and four blanks.
The main plateaus are +37.375, +29.375 and +3.375 ms. The reporter's finer check
also resolves a brief +21.5 ms plateau near 358 s. A blank is inconclusive.
These measurements establish the 34 ms change, but cannot identify which
source moved or whether any packets were lost.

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

This adds no queue, wait or DSP. Capture-time mute, source labels, sample-count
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

The isolated harness passed 89 in-tree tests plus three additional saved-file
replays. Integrated Windows filters, from the root with native prerequisites:

```text
cargo test -p meetily --lib --no-default-features -- audio::pipeline::track_drift_tests audio::capture_worker::tests audio::stream::queue_timing_tests audio::stream::live_reconnect_tests audio::pipeline::ring_buffer_tests audio::recording_state::tests audio::incremental_saver::tests audio::recording_saver::tests --test-threads=1
```

## What would distinguish the remaining causes

The mixer still has a finite waiting budget. In a separate 55-minute replay
with uninterrupted delivery, ±100 ppm mic clocks reached +367.250 and
−292.500 ms at 3,299 s. Adding 200 ms driver stalls to the slower mic
exhausted the allowance at 2,424.45 s. The mixer emitted 50 ms of silence,
then returned to wall time for a total 1,939 padded frames at 8 kHz
(+242.375 ms). This happened on both versions. A callback clock correction
cannot undo silence already emitted or reconcile indefinitely diverging
device rates.

Removing 8, 8 and 18 ms of mic samples **before** the app's queue also
produced the four plateaus, even with the correction. v0.2.24 already
[accounts for short confirmed queue losses](OPEN_REPORTS_AND_UPSTREAM_2026_11.md#what-the-timing-experiments-establish).
CPAL 0.15.3 omits the device frame position and does not expose the WASAPI
discontinuity or timestamp-error flags. A timestamp change alone cannot safely
establish a missing frame count. No existing recording is rewritten.

For a follow-up on the affected setup, pair the local CSV with a bounded,
opt-in numeric trace per source: negotiated rate/channels, packet frames,
capture and callback QPC deltas, clock read minus mapped callback time,
queue loss, mixer padding/discards and pause or replacement boundaries.
A diagnostic WASAPI adapter could also retain the `GetBuffer` frame position
and flags to distinguish missing packets from a timestamp jump. Keep audio,
transcripts and endpoint names out of the trace. Physical devices, the
reporter's cause and real inference load remain unqualified.
