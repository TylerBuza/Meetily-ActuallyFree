# Speaker attribution and capture provenance

This follows [PR #69](https://github.com/TylerBuza/Meetily-ActuallyFree/pull/69)
by @mhlas7 and @MartijnDeKlerk's report that retranscription carried stale
`You + Alice` labels onto system turns. Saved capture provenance allows
filtering before overlap scoring. [Room detection (#48)](https://github.com/TylerBuza/Meetily-ActuallyFree/pull/48)
and [bleed suppression (#70)](https://github.com/TylerBuza/Meetily-ActuallyFree/pull/70)
are separate changes.

## Data flow and persistence

- `audio/transcription/worker.rs` takes `CaptureSource::{Mic,System}` from
  the VAD chunk's device type. The event's `source` still carries a display
  label; `capture_source` carries `mic` or `system`. Live inference runs
  outside capture callbacks. Pyannote keeps track-specific centroids.
  Nemotron's system-only timeline supplies anonymous channels; names require
  acoustic evidence on the current turn.
- Both native Start paths register the same accumulator before ASR. A native
  `recording_id` scopes events and history. History stays available during
  Stop, then for 30 seconds or until a new Start replaces it. The main-window
  completion supplies that ID and the accumulated turn count. The WebView
  retrieves missing turns within four seconds and deduplicates by sequence ID,
  including zero. IndexedDB stores raw events; a per-recording journal replays
  edits on reload and crash recovery.
- Migration `20261219172900_transcript_capture_source.sql` adds nullable
  `capture_source` and `speaker_edited` (default false) without rewriting old
  rows. Imported, mixed-file, old and invalid origins remain unclassified.
  Speaker edits preserve source and set the edit bit, including clears and
  generated-looking names. Full and paginated reads expose both fields.
  Display merging requires the same source and adjacent nonoverlapping times.
- The live `transcripts.json` is a raw capture snapshot. SQLite is
  authoritative for saved labels and edits. Import and retranscription write
  their saved rows to JSON, and a speaker rerun mirrors SQLite after commit.
  JSON snapshots omit the transient `matched_person_id` kept in native history
  and IndexedDB. Automatic contact links require a current, actually matched
  profile. Displaced links are reconciled in the label or replacement transaction.

## Post-call behavior

`audio/capture_source.rs::RecordingAudio` selects complete retained tracks or
a single recording, honoring import metadata and rejecting ambiguous legacy
folders. Retranscription verifies the saved folder, keeps each fragment's
source through splitting and ASR filtering, and inserts accepted turns in
stable start-time order. Edits transfer with unambiguous, sufficient
same-source coverage. A mix cannot inherit a known-track edit, and concurrent
known-track speech can prevent a legacy mixed edit from transferring.

`diarization/attribution.rs::MeetingTimeline` keeps the model timelines
separate. Known mic rows default to `You`; known system rows score only
system activity. Model channel zero has no special identity on either track.
Unclassified rows can still use available timelines and keep legacy display
hints or custom names without treating those labels as source evidence.
Explicit edits win. Scoring uses half-open intervals rounded to milliseconds,
unites duplicate windows, rejects sequential ties, and never splits
transcript words to represent overlap. The original times remain intact.

## Native queue integration (#80)

Keep #80's `diarization::rerun_meeting(pool, meeting_id, audio_path,
num_speakers, threshold, engine, optional_pass)` as the shared command and queue
entry point. Reconcile these overlap points:

1. **`diarization/mod.rs`: selection and inference.** Resolve
   `RecordingAudio::resolve(folder.as_deref(), audio_path.as_deref().map(Path::new))`
   and use `infer_recording` on the blocking worker with #80's checkpoints.
   Preserve `MeetingInference { timeline, profiles, mic_embeddings }`.
   Profile keys are raw system channels; do not offset them by microphone
   channels. Propagate the checked `clustering::agglomerative` result at
   both offline clustering calls and the microphone enrollment check.
2. **`diarization/mod.rs`: write boundary.** The direct command here calls
   `attribution::apply_labels`, which owns its transaction. For a queued pass,
   use `attribution::apply_labels_in_transaction(&mut tx, meeting_id,
   timeline, profiles, solo)` at #80's `persist_speaker_labels` boundary.
   Both return `Result<Vec<(String, String)>>` (row ID, display label).
   Keep #80's verified transaction and commit/rollback ownership. Read and
   update labels and links within that same transaction; call
   `mirror_transcripts` and enroll `mic_embeddings` only after commit.
3. **`audio/retranscription.rs`, `audio/import.rs`, and `audio/common.rs`:**
   Supply #80's checkpoint to `split_segment_at_silence` and propagate its
   `Result` before mapping each retained fragment to its input track.
   Imports stay unclassified. Carry `capture_source` and `speaker_edited`
   through `TranscriptSegment`, SQL and JSON. Keep stable `start_ms` order
   and load by `audio_start_time, rowid`. The queue's verified transaction
   should own the prior-edit read and replacement. #72's saved-transcript
   refresh follows a successful commit.

The `diarize_meeting`, save, and retranscription command arguments are unchanged.
`get_transcript_history` now takes optional `recording_id` (`recordingId` in
Tauri invocation); unscoped calls only expose active history. Rust callers pass
`recording_id` to `start_transcription_task` and use
`online::assign_speaker(samples, CaptureSource)` instead of a boolean.
`live_nemotron::channel` and `voice_profiles::match_live_nemotron_turn(samples)`
replace label-based lookup. `LiveSpeaker.profile` and the values returned by
`match_offline_speakers` carry `MatchedProfile { person_id, name }`.

## Verification and limits

Native test filters for the integrated tree: `diarization::attribution::tests`,
`audio::capture_source::tests`, `audio::retranscription::tests`,
`audio::import::tests`, `audio::transcription::worker::tests`,
`audio::recording_saver::tests::transcript_only_stop`,
`capture_source_upgrade_preserves_old_rows_without_guessing_a_track`,
`diarization::online::tests`, `diarization::live_nemotron::tests` and
`diarization::voice_profiles::tests`. The local offline harness extracted
production code with stubbed Tauri, decoders and model inference. Its
121 tests used synthetic turns and temporary SQLite/JSON to exercise
dual-track routing, save/relabel/reload, reruns, unknown origins, boundaries,
migration, rollback, Start/worker/Stop history, and both batch ASR paths.

Key isolated Bun groups from `frontend/`:
`tests/hooks/{recording-start,live-transcript-source,transcript-recovery}.test.tsx`,
`tests/lib/{live-speaker-edits,transcript-turns}.test.ts` and
`tests/diarization/{combined-speaker-edit,speaker-line-review}.test.tsx`.
Run each file in its own Bun process. An isolated headless Chrome check
exercised real IndexedDB using synthetic events.

Full native and Next builds and the merged queue gate were not run.
Independent track provenance identifies what audio went to ASR; it does not
resolve microphone bleed, multiple in-room voices, or separate a mixed file.
Real speech, model accuracy, hardware and the installed WebView remain
unqualified.
