# Retranscription queue (#80)

From a saved meeting, choose **Enhance transcript** and **Add to queue**.
After a recording, the speaker prompt can queue transcription followed by the
selected speaker engine. **Keep live transcript** skips both. The sidebar
**Transcription queue** shows progress, errors, and warnings and offers
per-job Pause, Resume, Cancel, and Dismiss. Closing the window leaves work
running in the tray. Quitting discards unfinished work; saved transcripts remain.

In the post-recording speaker prompt, `PostCallProcessingWorker` puts the
existing secondary and primary actions in that order in a centered column
below the full card content. The column shrinks with the card, up to 16rem
wide; the buttons share its width, are at least 44px high and can wrap long
labels. `PostCallHandoffCard` reserves header space for the close control.

## Native ownership

- `audio/retranscription/queue.rs` admits up to 32 pending meetings, deduplicates
  by meeting, and keeps up to 32 terminal jobs. One eligible job runs at a time
  in admission order. A manual pause retains position without blocking later
  work; at most two started jobs retain buffers. Resume or cancel a parked job
  if both resident slots are occupied. An active import has separate ownership.
- Both native Start paths reserve live priority before waiting for the model
  lock. Capture uses the engine loaded for that Start. Failure releases the
  reservation after cleanup; success transfers it to native Stop through
  transcription drain, model unload, and audio save. Frontend model checks
  only test availability and cannot reserve or replace a resident model.
- A job keeps its decoder, VAD, ASR iterator, accepted results, and speaker
  state in process. `audio/batch.rs` releases the ASR model lease before parking
  and reloads the captured model on resume. Imports use the same lease and
  retain their input when capture takes priority. Built-in summary generation
  excludes batch model loads; live Start can proceed while a summary runs.
- Checkpoints include decoder packets, FFmpeg output and probe waits,
  normalization, resampling blocks, VAD blocks, ASR segments, and speaker
  windows. A single model load, native inference call, or claimed save is
  indivisible. The ASR splitter targets 25 seconds of audio per segment.
  These are safe points, not a measured wall-clock bound.
- SQLite is authoritative. Admission captures the meeting and a transcript
  fingerprint; replacement checks them under `BEGIN IMMEDIATE`. Until the
  save is claimed, pause, cancel, deletion, changed rows, or an error prevent
  replacement. A committed text pass is kept if the speaker pass fails.
  The queue uses the shared `diarization::rerun_meeting` and verifies the
  transcript again before writing labels. Folder mirror errors are warnings
  after commit. Meeting deletion and exit serialize with publication.

## Desktop interface

- `start_retranscription_command` returns `{ jobId, queue }`; optional
  `postCall: { engine, numSpeakers, speakersOnly }` selects the second pass or a
  speaker-only retry. `control_retranscription` takes `{ jobId, action }`.
- `retranscription_queue` and the `retranscription-queue` event return full
  snapshots with monotonic revisions. The frontend subscribes before reading
  and ignores stale responses. Admission and commit revisions distinguish a
  retry from a saved transcript or speaker change. A matching mounted view
  refreshes after each observed commit; summary waits for a successful refresh
  through the latest revision.
- WebView navigation or reload leaves accepted jobs in Rust. Only in-process
  state survives: there is no checkpoint recovery after app exit or crash.
  Exit cancels unclaimed work, allows workers three seconds to unwind, and
  waits for any publication before closing the database.

## Verification and integration

The post-recording prompt was checked in a Midnight production export on
`/meeting-details?id=…&source=recording` with synthetic meeting and queue IPC.
At 1280×760 and 700×520, both buttons measured 256×44 CSS pixels, with
64px card gutters and 8px between them. At 320×520 both shrank to 246px
wide; injected longer labels wrapped without overflow or crowding the close
control. Keyboard focus stayed on the existing tab order. Keep, Escape and
close dismissed without queuing; the primary action queued one Nemotron job
with automatic speaker count. The isolated `post-call-jobs` and
`hooks/recording-start` groups exercised the existing queue and recording
handoffs. These checks use no real capture or models.

The focused Rust fixture passed 105 tests. It compiled production queue, ASR iterator, publication,
shared speaker path, decoder, import, and selected recording/summary helpers
against controlled engine and application stubs. It exercised FIFO,
pause/resume, live preemption at model load and inference, cancellation and
deletion races, SQLite rollback, protected rows, mirror warnings, and
synthetic FFmpeg audio. The repository HE-AAC fixture checked timing and
identical decoded PCM. TypeScript checking and 74 tests across six isolated Bun
groups passed, including `post-call-jobs`,
`hooks/import-priority`, `hooks/transcript-refresh`, and `hooks/recording-start`.
The full Tauri build, desktop lifecycle, physical capture, and real model
inference still need integration verification.

At integration, put #72 committed-save hooks at the actual SQLite commits
(`audio/retranscription/persistence.rs` and the shared speaker writer) and retain
the folder mirrors under publication ownership. Carry the attribution change's
source fields through SQLite, `TranscriptSegment`, and JSON; use the shared
speaker writer for both entry points. #85 owns import folder selection; retain
its destination handling with the import lease and cancellation changes.
