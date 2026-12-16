# Interrupted recordings: incomplete FFmpeg concatenation

At `ba2d0ce`, a generated recording had three one-second, 48 kHz mono AAC
checkpoints. Replacing the middle MP4 with an interrupted write made FFmpeg
report a demux error but **exit zero**. The output was playable: 48 packets,
1.021333 seconds, just the first checkpoint. `IncrementalAudioSaver::finalize`
returned success and deleted all three inputs. `recover_audio_from_checkpoints`
reported three recovered chunks and wrote `.recovered`; `cleanup_checkpoints`
then deleted the intact tail. The frontend requests cleanup after saving the
transcript even if audio recovery fails.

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
- Recovery accepts both legacy flat and per-track folders. A sequence must
  start at zero and have no missing or duplicate indices. Removing a damaged
  middle file and retrying would otherwise shift the remaining audio earlier.
  Source counts must still agree with the mix. A mixed failure returns `failed`
  and cannot authorize cleanup through stale source markers; a failed source
  returns `partial` with its own checkpoints retained.
- `audio/recording_saver.rs` drains the accumulation task before finalization.
  If the required mixed track fails, it now tries to checkpoint the pending
  microphone and system tails independently before returning that error. They
  keep their original track names and order for a retry. The transcript and
  recording clocks are not rewritten.

## Local qualification

The isolated Windows Rust harness used the production saver modules, encoder,
chunk types and folder creation, with the Tauri command attributes omitted,
a test event sink and FFmpeg from PATH (`N-124279-g0f6ba39122-20260430`).
All inputs were generated in temporary folders. The regressions cover a
corrupt middle checkpoint, a previous good destination, cleanup after a
failed retry, a missing index, source-only corruption, blocked promotion and
recovery after the original inputs or destination were restored. The existing
legacy, long-name ordering, two-checkpoint and empty-recording tests also ran.

**15 passed**: 11 in-tree tests and four isolated replays. The original
three-chunk case and a half-truncated middle MP4 now fail without publishing
a prefix. After restoring the fixture, FFprobe found 144 packets (3.021333
seconds): every packet's SHA-256 matched its input in sequence, and PTS, DTS
and duration matched the intact pre-change concat command. The blocked Stop
still returned an error and emitted no success event. Removing the obstruction
then recovered all three tracks, each matching its own distinct 48 packets.

For the integrated native tests with the normal Windows build prerequisites
and frontend export, use these filters from the repository root:

```text
cargo test -p meetily --lib --no-default-features audio::incremental_saver::tests
cargo test -p meetily --lib --no-default-features audio::recording_saver::tests
```

This is a mux and recovery check. It cannot reconstruct missing samples or
infer a missing final chunk with no later index. FFmpeg stream copy is not a
decode or bit-integrity check; damage that yields only warnings can pass.
Checkpoint writes still require an available encoder and writable disk.
The recovery command still needs mixed checkpoints, so retaining failed
source files alone after partial cleanup does not give a source-only retry.
No physical capture, speech models, desktop WebView, installer or release was
qualified in this isolated run.
