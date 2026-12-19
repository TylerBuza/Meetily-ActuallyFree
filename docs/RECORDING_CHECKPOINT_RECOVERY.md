# Interrupted recordings: incomplete FFmpeg concatenation

At `ba2d0ce`, a generated recording had three one-second, 48 kHz mono AAC
checkpoints. Replacing the middle MP4 with an interrupted write made FFmpeg
report a demux error but **exit zero**. The output was playable: 48 packets,
1.021333 seconds, just the first checkpoint. `IncrementalAudioSaver::finalize`
returned success and deleted all three inputs. `recover_audio_from_checkpoints`
reported three recovered chunks and wrote `.recovered`; `cleanup_checkpoints`
then deleted the intact tail. The old frontend requested cleanup after saving
the transcript even if audio recovery failed.

There was a second loss on an actual mixed-track error. With a directory
blocking `audio.mp4` during Stop, the mixed checkpoint survived, but dropping
`RecordingSaver` discarded both pending source buffers. Clearing the obstruction
and retrying recovered only the mix (`partial`).

## Native ownership

- `audio/incremental_saver.rs` uses one `merge_checkpoints` path for Stop and
  recovery. Each attempt owns a fresh list and `.recovering` file beside the
  destination. FFmpeg copies the audio packets into MP4. A failed exit, an
  error-level diagnostic, empty output, or a failed sync or promotion prevents
  successful finalization and cleanup. The prior destination stays in place
  until promotion. `-xerror` also fails on normal AAC boundary timestamp
  warnings, so the check uses `-loglevel error -nostats` instead.
- The encoder writes to an unnumbered `.encoding` sibling. Only a nonempty,
  synced result can take the numbered name, without replacing an existing
  chunk. A failed encode leaves the buffer available for the next flush;
  crash debris is ignored. This adds a file sync per checkpoint on the saver.
- Recovery accepts both legacy flat and per-track folders. A sequence must
  start at zero and have no missing or duplicate indices. Removing a damaged
  middle file and retrying would otherwise shift the remaining audio earlier.
  Source counts must still agree with the mix. A mixed failure returns `failed`
  and cannot authorize cleanup; a failed source returns `partial` with
  **all** checkpoints retained, including the mix needed for the next attempt.
- `audio/recording_saver.rs` persists the final transcript after the ASR drain,
  before waiting for the audio task. Once audio drains, it attempts all three
  pending checkpoints **before** the first mux. The microphone and system
  tails keep their original track names and order for a retry.

## Native recovery authorization

At `0daec06`, a locked `.recovered` prevented resetting the marker. Releasing
the lock after a failed retry let cleanup delete a later numbered chunk.
Markers are now ignored. A successful `recover_audio_from_checkpoints` returns
a process-local `cleanup_token`; `cleanup_checkpoints` requires that token
and the same folder. A retry revokes the previous receipt before reading files.
Only the last 16 outstanding successes are retained. Cleanup consumes the
receipt, checks the complete input list and SHA-256 hashes of inputs and
published outputs, then removes only those numbered files and empty folders.
Missing, stale, partial and failed results cannot request deletion. Receipt
loss or a failed check leaves the originals on disk.

Both Start paths in `audio/recording_commands.rs` advance and exclusively
hold the recovery epoch through startup. `get_recording_state.recovery_epoch`
is null during startup, recording (including pause) and Stop: `recording_busy`
still covers the detached manager. Recovery requires the scan's `recoveryEpoch`
instead of the old unused sample rate. Recovery and cleanup serialize on a
blocking worker, independent of capture. Only a guarded rename or individual
removal can briefly delay a Start. No hashing or FFmpeg work holds that guard.
A Start, even one that has finished before the next check, rejects subsequent
publication and deletion by older jobs. This protects against the native
recorder and other recovery commands, not arbitrary external filesystem races.

## Recovery dialog

At `01b087ef`, a failed device preference read disabled Start and also hid
interrupted meetings for as long as the read failed. An unsaved transcript
could pass the seven-day retention limit without a recovery offer.

`useRecordingStartup` now permits recovery after setup, crash handling and
recording notice acknowledgement. This keeps the once-per-session offer
out of the blocking dialogs. `RecordingStateProvider` combines that permission
with an idle recorder (`IDLE` or `ERROR`, no recording, activity or pause)
to expose `canRecoverTranscripts`. Both the home page and the recovery hook
use it. A pending, failed or retried device read leaves that permission alone;
the separate [Start checks](CAPTURE_STARTUP.md#launch-ownership-and-readiness)
still require the saved devices. A new Start retires the offer at preflight,
and recovery waits through the final transcript drain, save and navigation.

`frontend/src/hooks/useTranscriptRecovery.ts` checks the native idle epoch
before scanning IndexedDB and again before offering the result. Recorder
preflight, capture, Stop, navigation and newer scans retire old callbacks.
Recovery and deletion re-read the offered row's start, update time, count,
folder and saved flag. A row without a folder never borrows the live manager's
folder. The transcript can still be saved to SQLite when media returns
`failed`, `partial` or `none`. A rejected ownership check abandons the job.
Only a confirmed SQLite save with full media success can send `cleanupToken`.
`frontend/src/app/page.tsx` hides the dialog while busy, cancels delayed
navigation and distinguishes partial audio from missing audio.

The saved flag tracks the SQLite transcript, so a partial audio recovery
keeps the native inputs without offering a second transcript import.
There is no separate audio-only retry button. A database write already
dispatched cannot be cancelled: if ownership changes during that write,
the hook skips marking and cleanup and a later import can duplicate the row.

## Stop persistence follow-up

At `7d8fbe1`, holding checkpoint `000` open on Windows without delete
sharing let Stop publish all 144 AAC packets, then delete `001` and `002`.
After releasing the handle, a simulated reload before database save treated
`000` alone as complete and replaced the MP4 with 48 packets.

Stop now deletes in ascending numeric order and stops at the first failure.
A lock on `000` leaves all three chunks for a complete retry. A lock on
`001` or `002` leaves only a suffix starting above zero, which recovery
rejects before publication. With no lock, cleanup leaves no checkpoints.
`stop_cleanup_never_leaves_a_recoverable_prefix` checks all four cases on
Windows, including the final MP4 digest. A separate generated three-second
replay retained all 144 packet hashes, PTS, DTS and durations in every case.

At `0daec06`, the transcript listener still wrote drained updates to the
detached accumulator after Stop took the recording manager. A blocked mixed
destination left `transcripts.json` at “early” despite the accumulator's
“late” revision. `RecordingSaver::persist_stop` now saves “late” and returns
the media error. A failed transcript write likewise cannot skip the audio
attempt. Failed promotion of a complete final transcript retains the staged
`.transcripts-*.json` in the same meeting folder and reports its path. If
both fail, the error includes both causes. A failed save does not publish
completed metadata or emit `recording-saved`. Disk or encoder failures can
still prevent writing a backup; the backup file is for manual recovery.

The isolated Windows saver filter passed six in-tree tests and two extra
Stop replays with generated input. They exercise a revised and an appended
late segment, blocked transcript and audio destinations alone and together,
a transcript-only save, all three saved tracks and successful metadata.

## Local qualification

The isolated Windows Rust harness used the production saver modules, encoder,
chunk types and folder creation, with the Tauri command attributes omitted,
a test event sink and FFmpeg from PATH (`N-124279-g0f6ba39122-20260430`).
All inputs were generated in temporary folders. The regressions cover a
corrupt middle checkpoint, a previous good destination, cleanup after a
failed retry, a missing index, source-only corruption, blocked promotion and
recovery after the original inputs or destination were restored. The existing
legacy, long-name ordering, two-checkpoint and empty-recording tests also ran.

**27 passed**: 19 in-tree tests and eight isolated replays. The original
three-chunk case and a half-truncated middle MP4 now fail without publishing
a prefix. After restoring the fixture, FFprobe found 144 packets (3.021333
seconds): every packet's SHA-256 matched its input in sequence, and PTS, DTS
and duration matched the intact pre-change concat command. The blocked Stop
still returned an error and emitted no success event. Removing the obstruction
then recovered all three tracks, each matching its own distinct 48 packets.
The follow-up also exercised the locked-marker reproduction, replacement and
addition of inputs, output mutation, repaired-source retry, replayed receipts,
encoder interruption and a Start between mux and publication. The harness
extracted the native busy flags and `recording_busy` to check both commands
during active capture, overlapping Stop and detached Stop. These were simulated
state transitions, not hardware sessions or a full command-layer build.

From `frontend/`, separate Bun 1.3.10 invocations passed
`bun test tests/hooks/transcript-recovery.test.tsx` (15) and
`bun test tests/hooks/recording-start.test.tsx` (33). The recovery tests
mock native and IndexedDB calls, covering media statuses, missing receipts,
unknown state, reload during capture, stale scans and confirmations, changes
during mux, database and cleanup awaits, and transcript speaker/timing retention.

For the device preference regression, also run
`bun test tests/hooks/meeting-startup.test.tsx` separately. It mounts the
layout, home page, dialogs and recovery hook with synthetic IPC and IndexedDB
rows. A transcript one minute from expiry can be previewed, saved and marked
while device reads keep failing. Other cases cover a device reply during
save, preflight, paused or live capture, and a detached Stop. The tests use
simulated storage and do not change the retention policy.

For the integrated native tests with the normal Windows build prerequisites
and frontend export, run both filters together from the repository root:

```text
cargo test -p meetily --lib --no-default-features -- audio::incremental_saver::tests audio::recording_saver::tests
```

This is a mux and recovery check. It cannot reconstruct missing samples or
infer a missing final chunk with no later index. FFmpeg stream copy is not a
decode or bit-integrity check; damage that yields only warnings can pass.
Checkpoint writes still require an available encoder and writable disk.
Pre-mux flush protects source tails from a hung concat. The synchronous
raw encoder can still stall before that point; there is no new child-process
watchdog. Recovery adds sequential reads for hashing, and an interrupted
cleanup can leave a subset of verified inputs beside the completed outputs.
No physical capture, speech models, desktop WebView, installer or release was
qualified in this isolated run.
