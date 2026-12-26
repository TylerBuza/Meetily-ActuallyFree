# Development map: how the recording and speaker paths connect

This is an orientation map for contributors and coding agents, not a substitute
for reading the owning code. The map describes this branch's implementation;
release availability and qualification are separate facts documented below.

### Public website and downloads

The [project site](https://tylerbuza.github.io/Meetily-ActuallyFree/) is static
HTML/CSS in `site/`, separate from the desktop WebView. `scripts/build-pages.py`
stages an allowlist of site files, the app icon and the demo workspace screenshot
into an empty directory. `.github/workflows/pages.yml` publishes that directory
from `main`. To preview, run `python scripts/build-pages.py <empty-directory>`,
then `python -m http.server --bind 127.0.0.1 --directory <that-directory>`.
For a release, check the platform links in both `README.md` and `site/index.html`:
`releases/latest` is Windows only; macOS and Linux preview links use their own
published tags. If the public URL changes, update canonical, social and
structured-data URLs and `site/sitemap.xml` together.

## 1. Keep these three responsibilities separate

| Responsibility | Owner | Meaning |
| --- | --- | --- |
| Transcription | Parakeet, Whisper, or configured provider | Produces words and transcript timing. |
| Diarization | Selected Pyannote/WeSpeaker or Nemotron engine | Assigns meeting-local speaker labels to audio/transcript turns. |
| Capture provenance | Independent microphone/system tracks | Establishes the local `You` label; it is not inferred from speaker channel 0. |

See [speaker attribution and capture provenance](SPEAKER_ATTRIBUTION.md) for
the persisted fields, recovery lifetime, attribution rules, and queue handoff.
Nemotron is diarization, not voice isolation. Its overlapping activity predictions
do not produce separate audio tracks for each remote voice. Names, voiceprints,
and a model's anonymous speaker channels are also different concepts.

## 2. Recording data flow

For meeting prompts and opt-in automatic Start/Stop, see
[Windows meeting detection](WINDOWS_MEETING_DETECTION.md). It covers #76,
WASAPI session ownership, the WebView readiness handshake, process-only prompts
on macOS/Linux, and the limits of inferring a call from audio activity.

See the [November issues, PRs and upstream release review](OPEN_REPORTS_AND_UPSTREAM_2026_11.md)
for the per-app scope check, capture resampler/queue timing fixes, local drift
measurement tool, revised Parakeet sources, and hardware qualification limits.

Speech-start pre-roll, live system speech sensitivity, and real-call replay
qualification are documented in [LIVE_SPEECH_RETENTION.md](LIVE_SPEECH_RETENTION.md).
Sample continuity across jittered capture callbacks and issue #40 qualification
are documented in [AUDIO_CALLBACK_CONTINUITY.md](AUDIO_CALLBACK_CONTINUITY.md).
That note also covers the Windows/shared-mixer and macOS follow-ups for #42:
Windows CPAL mic/system blocks and macOS CPAL mic blocks use bounded workers, with
capture timestamps, queued mute state, and stop/drain ordering owned by
`audio/stream.rs`, `audio/pipeline.rs`, and `audio/recording_manager.rs`.
CPAL capture age is converted to block-end recording seconds before processing.
On Windows, each CPAL stream uses WASAPI intervals to bound the callback's
active recording time. See [Windows track timing and issue #73](WINDOWS_TRACK_TIMING.md)
for the 20-minute saved-track comparison, 1,209-second replay and
[opt-in offline counterexamples](WINDOWS_TRACK_TIMING.md#opt-in-offline-counterexamples)
showing why lag alone cannot distinguish callback delay, upstream loss and clock error.
The shared mixer uses its full 400 ms missing-source allowance and drains input
before enforcing further waiting; it no longer pops queued samples off the front.
Per-instance local logs count inserted silence and discarded late samples.
Timeline resets save both pending source tails before replacing the mixer origin.
Windows Stop gates new callbacks and bounds native cleanup to three seconds per
stream; new capture is blocked while timed-out cleanup still owns a native stream.
Twenty-two pipeline regressions passed on Windows, including ten-minute dual
source skew/stall replays, bounded missing-source output, and queued mute state.
The ignored `audio::pipeline::hardware_qualification` test opens explicitly named
Windows endpoints and exercises the production mic worker, dual VAD, mixer, and
native Stop without saving audio. See the continuity note for its opt-in command,
results, and limitations (especially silent microphones and omitted ASR).
The corrected 11-minute G733 capture-only soak passed with 35 ms native Stop and
all nonzero system samples preserved. The microphone supplied silence; speech
retention remains unqualified. The native suite passed 370 tests (ten opt-in tests
ignored normally), including 22 pipeline and eight worker regressions.
Published previews predate these corrections; see the linked continuity note
for verification and limits.
The #42 follow-up uses `audio/capture_worker.rs` for explicit close/drain and a
bounded wait independent of retained native callbacks. Its five std-only
regressions passed on synthetic inputs; physical Mac Stop, missing microphone
audio, and live-text gaps remain unqualified (see the linked continuity note).
`AudioMixerRingBuffer` also recovers a source clock left behind emitted silence
or a full-window callback loss, but only once fresh capture timestamps reach the
un-emitted timeline. Old queued frames still cannot overwrite saved silence.
All 17 native pipeline regressions passed on Windows. Mac candidate builds run
worker and source-continuity regressions before upload.
The separate macOS system tap in `audio/capture/core_audio.rs` now survives
ring-buffer pressure and closes its async wake registration race; neither path
has a physical macOS reproduction/qualification yet. Its aggregate device keeps
`tapautostart` off: with it on, the HAL ran no IO until something played, so a
meeting started in silence stopped after five seconds (issue #42; physical
reproduction and local fix check in [OCTOBER_PR_INTEGRATION.md](OCTOBER_PR_INTEGRATION.md)).
A later tap stall warns the user (`RecordingState::report_warning` →
`recording-audio-route-warning`) and keeps the microphone recording.
The home screen's macOS computer-audio banner (`hooks/usePermissionCheck.ts`,
`components/PermissionWarning.tsx`) reads Audio Capture authorization from TCC
through `get_system_audio_permission_status` in `audio/permissions.rs`. That uses
the private `TCCAccessPreflight`, resolved with `dlopen` at runtime, because Apple
has no public query and a tap returns zeros both when denied and in silence.
Granted means no banner, with no audible proof needed on each launch. Denied and
not-yet-asked get their own advice. TCC answers from a per-process cache: on
macOS 26.6.2 a grant from the prompt that "Check again" triggers kept reading
not-yet-asked in that process until restart (checked with an ad-hoc build).
Readable permission states are therefore asked again in a short-lived copy of the
app binary. `main.rs` handles `--audio-capture-status` by printing the code and
exiting before Tauri starts. Audible samples from the session-scoped probe also
clear the banner unless TCC explicitly denies access. If the symbol is missing,
the status is `unknown` and only the probe decides. Covered by
`tests/hooks/permission-check.test.tsx` and two native tests in `permissions.rs`;
the native check that the symbol resolves only runs on macOS.

October 22 follow-up: all readable TCC states, including granted, are rechecked
in the short-lived helper to avoid trusting a cached grant after revocation.
An explicit denial clears earlier session probe evidence; unknown status retains
the audible-probe fallback. Candidate CI tests the packaged helper with a timeout
and runs the full native library suite. See [MACOS_OCT22_STABILITY.md](MACOS_OCT22_STABILITY.md).
`frontend/src/app/layout.tsx` now loads packaged Inter font files from
`@fontsource-variable/inter` rather than fetching Google CSS during a Next
production build. `globals.css` owns `--font-sans`, and `frontend/pnpm-lock.yaml`
pins the bundled font package; this removes a network-dependent build step.

Meeting details layout lives in `frontend/src/app/meeting-details/page-content.tsx`.
The transcript/notes separator stores the preferred document width locally.
Pointer moves are coalesced to one preview per frame; keyboard resizing also
commits a preference. Temporary constraints leave that preference intact. Below
726px of usable pane width (340px transcript + 6px divider + 380px document),
the panes stack. See `components/meeting/MeetingHeader.tsx` and `MeetingDocument.tsx`
for the wrapping toolbars, and [desktop UI](#desktop-ui) for layout checks.
For **Your notes** in a saved meeting, see [meeting notes](MEETING_NOTES.md)
for edit ownership, write ordering, navigation, and retry behavior.
For date formatting, list filtering, virtualized rows, live text and scroll
behavior, and deep links into paginated transcripts, see
[library and transcript rendering](TRANSCRIPT_RENDERING.md).

```text
recording_commands.rs: start command
  -> initialize selected live diarizer before capture (blocking work off Tokio)
  -> recording_manager.rs: devices + recording state + capture/pipeline
     -> pipeline.rs: align microphone and system audio into windows
        -> separate VAD processors for microphone and system
           -> vad.rs: resample to 16 kHz
              -> continuous observer BEFORE silence removal
                 -> system only: live_nemotron::feed(recording_sample, audio)
              -> VAD speech turns -> transcription queue
        -> persist mic/system source tracks and mixed playback audio
     -> transcription/worker.rs: transcribe each source's speech turn
        -> microphone: You
        -> Pyannote selected: online embedding/centroid speaker matching
        -> Nemotron selected: query streaming timeline by turn start + duration
         -> transcript-update event with independent capture_source
           -> frontend TranscriptContext + live transcript view
           -> native recording transcript accumulator/save path
```

### Source files to read together

Paths below are relative to `frontend/src-tauri/src/` unless marked frontend.

| File | Owns / why it matters |
| --- | --- |
| `audio/recording_commands.rs` | Start/stop orchestration, selected-engine initialization, task lifetime, and transcript-update saving. Both recording start entry points need consistent behavior. |
| `audio/recording_manager.rs` | Starts capture and the audio pipeline, coordinates source state and recording storage. |
| `audio/pipeline.rs` | Alignment, independent source VAD, queueing completed turns, source/mixed track persistence, final audio drain. |
| `audio/vad.rs` | Resampling and VAD clocks. `process_audio_observed` supplies continuous 16 kHz audio before speech segmentation. |
| `audio/transcription/worker.rs` | ASR execution and the separate capture source, editable label and recording ID carried by transcript updates. |
| `diarization/online.rs` | Selects the live engine at recording start; retains the existing Pyannote/WeSpeaker online clustering implementation. |
| `diarization/live_nemotron.rs` | Dedicated streaming inference thread, bounded queue, timestamped history, overlap lookup, error notification, and input-close/stop distinction. |
| `diarization/nemotron.rs` | Validates the pinned model and adapts the attributed Sortformer API to Meetily. Live configuration must not change offline defaults. |
| `diarization/sortformer/` | Attributed model implementation, including speaker cache, feed/flush, streaming profiles, and ORT session construction. Preserve license/attribution. |
| `audio/recording_saver.rs`, `audio/incremental_saver.rs` | Raw transcript snapshots and retained recording tracks. SQLite is authoritative for saved speaker edits. |
| `audio/import.rs`, `audio/recording_preferences.rs` | [Import destination](IMPORT_RECORDINGS_FOLDER.md): saved folder lookup, source copy, and errors before transcription. |
| `frontend/src/contexts/TranscriptContext.tsx` | Frontend transcript events, ordering/buffering, local recovery, and live state. |

### Time and identity invariants

- Recording duration uses a single monotonic clock in `audio/recording_state.rs`.
  Stop freezes elapsed/active time (including an open pause in paused time);
  stream cleanup leaves that snapshot for `save_recording_only` and analytics.
  Starting a new recording resets it. Adapted from Simone Scarduzio's
  [PR #58](https://github.com/TylerBuza/Meetily-ActuallyFree/pull/58);
  `duration_survives_stop_and_cleanup_then_resets_for_next_session` covers the
  state transitions independently of transcript availability.
- [Checkpoint recovery](RECORDING_CHECKPOINT_RECOVERY.md) builds on the numeric
  AAC ordering and cleanup markers from reviewing
  [PR #60](https://github.com/TylerBuza/Meetily-ActuallyFree/pull/60).
  Stop and recovery now stage each MP4 and reject it if FFmpeg logs errors,
  even when it exits with code 0. Recovery rejects gaps and duplicates in
  checkpoint numbering. If the mix fails at Stop, the saver tries to
  checkpoint both pending source tails for retry.
  Synthetic Windows tests checked packet order and timestamps after retry,
  not physical capture or the track drift in issue #73.
- Capture/pipeline input is currently configured at 48 kHz. The streaming observer
  receives **16 kHz mono**, using the exact same resampled audio as VAD.
- Observer start positions and Sortformer segment boundaries use **16 kHz sample
  indices**. Transcript chunks carry recording-relative **seconds**. VAD speech
  boundaries expose **milliseconds**. Convert explicitly at boundaries.
- The observer position includes the VAD frame buffer, not just processed frames.
  Ignoring that buffer causes timestamp drift between diarization and transcripts.
- Preserve silence and timeline gaps. Concatenating VAD speech turns without
  their gaps is not a continuous recording and corrupts streaming timing.
- Mic and system audio must not be mixed before source attribution. Microphone
  audio retains `You`; remote model channels remain `Speaker N`.
- Speaker channels are meeting-local. The live model/cache is recreated for each
  recording. Changing settings during a call affects the next live session.
- A speaker rerun scores only the matching track for each classified turn and
  may render simultaneous system voices as a combined label. Do not split
  text or fabricate word timestamps to represent within-turn speaker changes.

### Worker and shutdown ownership

The capture path only attempts a nonblocking send. A dedicated thread owns the
Nemotron model; ASR workers read its shared timeline rather than running model
inference on the capture/Tokio thread. The queue holds 600 50 ms windows. Full or
disconnected input reports an error and disables that session's labeling.

`finish()` closes streaming input after the pipeline has submitted its remaining
audio. The worker drains, flushes its final lookahead, and publishes a completion
watermark. **Do not destroy the timeline at this point**: final transcription
turns still need it. `stop()` releases the session after transcription processing
has been drained by recording-stop orchestration. Startup failures also clean up
the live session.

The low-latency profile buffers 1.04 s of audio, emits 0.72 s strides, and uses
0.32 s lookahead. These model parameters are not an end-to-end UI latency claim:
VAD boundaries, ASR time, and queue load also contribute. Timeline lookup waits
at most 1.5 s; history is limited to ten minutes. Missing/failed results retain
source labels rather than guessing a speaker or switching engines.

## 3. Post-call processing and model selection

Summary request timeouts, cancellation and restart recovery, generated-title
ownership and completion refresh are documented in
[SUMMARY_GENERATED_TITLES.md](SUMMARY_GENERATED_TITLES.md).
For Settings → Summaries, the meeting picker, and native template selection
before an automatic or manual run, see [SUMMARY_TEMPLATES.md](SUMMARY_TEMPLATES.md).

`diarization/mod.rs` owns persisted engine settings and offline command dispatch.
Nemotron is Auto-detect only; manual counts belong to Pyannote. Rerunning speaker
identification must preserve transcript text, row identity, and timestamps.
`diarization/attribution.rs` owns shared assignment and transaction logic;
`audio/capture_source.rs` owns recording selection shared with retranscription.
Read [PR34_NEMOTRON.md](PR34_NEMOTRON.md) before changing that contract.

The [retranscription queue](RETRANSCRIPTION_QUEUE.md) owns manual and post-call
work in Rust. `audio/retranscription.rs` admits and publishes jobs;
`audio/retranscription/queue.rs` owns scheduling and live priority. Frontend
`PostCallJobsContext.tsx` observes native snapshots above navigation, the sidebar
controls individual jobs, and `PostCallProcessingDialog.tsx` refreshes the
matching meeting. `useDiarizationEngine.ts` refreshes the engine choice for
speaker dialogs, including native activation events and stale-response guards.
The post-recording action layout belongs to `PostCallProcessingWorker.tsx` and
`PostCallHandoffCard.tsx`; the queue note records the synthetic layout and
handoff checks for keeping the live transcript or queuing Nemotron auto-detect.

See [Cohere Transcribe 2 post-call](COHERE_TRANSCRIBE_2_POST_CALL.md) for the
local-only helper-process architecture, model pins, batch lifecycle, transient
word timestamps, packaging, and remaining limits. Cohere is not available for
live capture, import, or cloud transcription.

Live ASR and post-call ASR defaults are independent. Optional Whisper activation
saves the **post-call** default; it must not replace the live Parakeet selection.
See [Whisper transcription language](WHISPER_LANGUAGE.md) for the shared Whisper
preference, recording lock and startup synchronization.
See [Interface language](I18N.md) for automatic device-language detection,
English, Simplified Chinese, Japanese setup and live-switch tests. The
display preference is independent of transcription and summary languages.

### Switching a resident transcription model

Import and retranscription use `audio/batch.rs` and `audio/common.rs`'s batch
lease, but direct
load commands also reach `whisper_engine/whisper_engine.rs` and
`parakeet_engine/parakeet_engine.rs`. Each engine serializes load/unload
independently. `load_model` snapshots the name before clearing the old model:
holding a name read guard through the clear would deadlock its name write
and block readiness behind the inference lock. A same-name hit requires
a resident object. Clear and publication take the inference writer, then
the name writer, before changing either field. A failed replacement leaves
both empty; an unavailable catalog entry is rejected before clearing.

Native test filter `model_switch_releases_` covers cancellation while waiting
for inference, retry with a vanished temporary path, readiness, and stale-name
retry in both engines. These tests seed names and hold inference guards; they
do not initialize real models or qualify hardware or a reported freeze.

## 4. Optional download ownership and UI synchronization

### October integration interfaces

- `speakerUtils.ts` splits overlap labels for display and live aliases. Native
  `PeopleRepository` renames exact components transactionally; optional `from` on
  `reassign_transcript_speaker` selects one component without losing other voices.
  Speaker edits preserve transcript rows, text, timestamps, and source provenance.
  Coverage: `combined-speakers`, `combined-speaker-edit`, `live-speaker-edits`, and
  the native person-repository regressions.
- The meeting header gets line counts for every distinct saved label from
  `api_get_meeting_metadata`, independently of transcript pagination. On first
  open and post-call refresh, `meetingSpeakerRoster` splits those labels into
  people: a shared line contributes once to each voice, never a separate
  participant. Person cards and merge choices use that same roster; transcript
  rows retain their original overlap labels. `combined-speakers.test.ts` covers
  the five-label/three-person case and `speaker_counts_cover_unloaded_pages_and_refresh_after_relabeling`
  covers a later-page voice and a saved label change. The page also checks that
  its loaded meeting ID matches the route before attaching the post-call view.
  A browser preview with 105 synthetic lines showed the same three participants
  on recording handoff, after “Keep live transcript” refreshed that meeting, and
  after navigating away and back. These checks concern the display of assigned
  labels, not diarization accuracy.
- Saved meeting **Show lines** (#83): `PersonCard` opens `SpeakerLineReview`
  in the transcript pane. It matches components using the roster's
  `splitSpeakerLabel` / `speakerKey`, then passes the matching **raw** labels
  as optional `speakerLabels` to `api_get_meeting_transcripts`. The repository
  filters before counting/paging and orders by recording start and SQLite
  `rowid` (insertion order for equal or missing times, not random UUID order).
  Review holds one 100-row page, discards superseded requests and re-queries on
  metadata refresh. Normal pagination, export and summaries keep the full
  meeting scope. Review disables turn merging and playback follow; Previous/
  Next (or ↑/↓ on the controls) select saved lines, Play starts the existing
  mixed recording at the original seconds, and Show all or Escape leaves review.
  Missing times or audio still allow text review. This is continuous playback,
  not voice isolation. `SpeakerIdentityDialog` reports line vs meeting scope:
  only meeting-wide edits retarget the reviewed label. Roster grouping does
  not broaden an edit: a shared row uses the unique matching stored component,
  and ambiguous matches or grouped bulk edits require an explicit label choice.
  The dialog shows the exact spelling and its own line count. Other spellings
  and `You` aliases remain reachable via “Review unchanged labels”. Tests:
  `speaker-line-review.test.tsx`, `combined-speaker-edit.test.tsx` and native
  `speaker_pages_filter_before_paging`,
  `transcript_pages_keep_insertion_order_for_missing_and_equal_times` and
  `combined_speaker_edits_preserve_other_voices_and_transcript_data`.
  Chrome preview at 1440, 650 and 480 px used 205 synthetic rows and a silent
  WAV. It checked page two of 105 matches, keyboard navigation, advancing
  playback from toolbar and row timestamps, a bulk rename, a shared-line edit
  and return to the transcript. A second four-line fixture checked that editing
  `alice` in `Bob + alice` leaves `Alice` reachable and editing `Jay (You)`
  on one shared row leaves `You` unchanged. This does not qualify real recording alignment
  or the installed desktop WebView.
- Markdown export uses `exportMarkdownFrontmatter.ts` and the current
  `useCopyOperations` hook. Named overlap components get separate optional links;
  generic labels do not become contacts. Other formats retain their old rendering.
  See [meeting export integrity](MEETING_EXPORT.md) for the combined-document
  read checks in `meeting-export.ts` and shared transcript and summary handling
  in `meeting-export-content.ts`.
- [Automatic export (#72)](AUTOMATIC_EXPORT.md) is opt-in under Settings →
  General. SQLite triggers enqueue committed meeting changes. `src-tauri/src/auto_export/`
  owns folder approval, snapshots, retries and publication; `AutoExportWorker`
  runs the shared document renderers in a Web Worker. Keep retranscription and
  attribution updates on the managed database pool so they wake the exporter.
- Vocabulary IPC names are now model-neutral (`api_get_vocabulary`,
  `api_save_global_vocabulary`, `api_save_meeting_vocabulary`). Existing vocabulary
  database tables remain. `parakeet_engine/model.rs` owns glossary token boosts and
  post-decode canonicalization; the seven synthetic regressions are not speech
  accuracy qualification. Import/live/post-call paths pass the saved glossary.
- Linux source builds map transcription `hipblas` to llama-helper `rocm` and
  resolve distro-specific SDK paths. Four ROCm parser regressions and normalized
  shell syntax checks ran; actual AMD build/inference did not.

See [OCTOBER_PR_INTEGRATION.md](OCTOBER_PR_INTEGRATION.md) for reviewed but blocked
PR #22/#38, qualification, and release status. The integrated shared changes are
included in Windows v0.2.23; published v0.2.20 installers do not contain them.

`frontend/src/contexts/OptionalModelDownloadsContext.tsx` owns optional jobs above
onboarding and Settings so normal navigation does not cancel them. This is not an
OS background service. An app exit and a WebView reload are different lifetimes.
`components/shared/DownloadProgressToast.tsx` consumes these jobs alongside
Parakeet and built-in summary transfers. After the setup download step, active
jobs share a title-strip disclosure (hover, click or keyboard; Escape closes).
The provider de-duplicates transfer results and expires terminal state without
clearing an active retry. Optional activation and its notifications stay in the
context. `shared/ModelCard.tsx` renders the separate selection, transfer and
deletion targets in Settings; the managers own their native commands. Discovery
can return `{Downloading: {progress}}` while progress events carry a number.
Reopening Settings reads native status; reaching 100% alone does not enable a
model. See `tests/download-progress/` for activation, cancellation, late listener
cleanup, focus continuity and progress semantics.

For Nemotron, `download_diarization_models` in `diarization/mod.rs` performs the
verified download **and persists engine activation in native code**. On success
it emits `diarization-engine-changed`. This prevents page reloads from discarding
a required preference save in an abandoned JS completion callback.

The native event updates the optional-download card, Diarization Settings, and
open speaker dialogs. The frontend `optional-model-preferences-changed` DOM event
also refreshes preference views for frontend-triggered changes. These events are
different transports; neither is itself the persisted source of truth.

Read [NEMOTRON_NATIVE_ACTIVATION.md](NEMOTRON_NATIVE_ACTIVATION.md) for the regression
and installed-app test. Read [V0219_BACKGROUND_SETUP.md](V0219_BACKGROUND_SETUP.md)
and [V0220_OPTIONAL_ACTIVATION.md](V0220_OPTIONAL_ACTIVATION.md) as historical notes;
later fixes supersede earlier behavior. The post-v0.2.18 follow-up moves optional
Whisper activation into `whisper_download_model(enablePostCall=true)` and adds
native `uninstall_optional_model` ownership in `optional_models.rs`; see the
updated native-activation note for locking, settings events, tests, and limits.

## 5. Acceleration and packaging are separate from ASR selection

Windows Nemotron uses the pinned shared ONNX Runtime/DirectML integration, with
CPU-session recreation when provider initialization fails. It does not inherit
Whisper's CUDA/Vulkan/CPU backend selection. Read `onnx_runtime.rs`,
`frontend/src-tauri/build/onnxruntime.rs`, and the Sortformer session builder before
changing runtime loading or execution-provider settings.

Labs Parakeet GPU acceleration is a separate native preference in
`parakeet_engine/labs.rs`. It reloads the selected Parakeet model and places the
encoder session on DirectML device 0; the decoder and preprocessor remain on
CPU. Provider initialization errors are reported to Settings and the prior
preference/model is restored. This does not change Nemotron or Whisper's
backend. `get_local_stack_status` reports the native preference to the Local
stack UI; its previous Parakeet CPU pill was fixed text. An ignored test with
the installed v3 INT8 model and synthetic silence confirms encoder nodes run
on both DirectML and CPU; real speech performance remains unqualified.

The universal Windows build script is
`frontend/scripts/build-universal-windows.ps1`. It packages CPU/Vulkan/CUDA app
variants; the runtime payload must match the one validated in tests. Validate with
`node frontend/scripts/verify-windows-release.mjs`.
For CPAL microphone/loopback format negotiation and the Windows setup backend
handoff, including focused test commands and qualification limits, see
[HARDWARE_SETUP_COMPATIBILITY.md](HARDWARE_SETUP_COMPATIBILITY.md).
The packager reads release notes with .NET `ReadAllText` so Windows PowerShell
does not attach provider/filesystem metadata to updater `notes`. The payload
verifier requires `notes` to be a string. This was caught during v0.2.18 draft
preparation; the manifest/checksums were regenerated and reverified without
changing the signed executable payloads.

The local Windows v0.2.27 candidate uses [RELEASE_V0227.md](RELEASE_V0227.md)
for the GitHub and updater notes. For source scope and focused Windows checks,
see [desktop database upgrades](../ARCHITECTURE.md#desktop-database-upgrades)
for #87, [crash reports](../ARCHITECTURE.md#crash-reports) for #88, and the
[Parakeet download follow-up](OPEN_REPORTS_AND_UPSTREAM_2026_11.md#december-25-follow-up-parakeet-downloads).
The full candidate gate and signed payload verification are separate from those
focused tests.

`frontend/src/components/UpdateDialog.tsx` is shared by `UpdateCheckProvider`
and About. Radix portals the dialog to `body`, where it inherits the theme
set on `html` by `lib/app-theme.ts`. Keep updater colors and focus overrides
on the dialog itself. A Chrome check with mocked update events switched
Midnight, Charcoal and Vanilla while open, covering available, preparing,
17% downloaded, installing, error and keyboard focus. This checks rendered
contrast, not the installed WebView or native update flow.

After download, the signed Windows `universal-updater.exe` is the NSIS engine,
not the separate setup bootstrapper. See [native update progress](WINDOWS_UPDATE_PROGRESS.md)
for the passive dialog, progress ownership and isolated fixture checks.

## 6. Tests, qualification, and historical notes

Crash diagnostics are mapped in [ARCHITECTURE.md](../ARCHITECTURE.md#crash-reports).
`src-tauri/src/diagnostics.rs` persists a bounded native lifecycle timeline for the
next crash ZIP; `crash_report.rs` owns session recovery and export. Run native
`diagnostics::tests` and `crash_report::tests` for timeline/privacy/rollover coverage.
October 28 verification: the targeted Windows CPU native invocation passed 14
tests (13 journal/crash-report tests plus the existing audio diagnostic test).
It used MSVC and LLVM 18/libclang; local LLVM 22 produced invalid opaque Whisper
bindings, so the Whisper build cache was regenerated with LLVM 18. TypeScript
5.9.3 checking passed using a clean pnpm dlx compiler because the local compiler
package was incomplete. Three isolated combined-speaker/edit/export frontend
files also passed all 14 tests while rechecking #44. These were synthetic/temp-file
tests, not a real Teams/Vulkan freeze reproduction or physical Mac qualification.
Windows v0.2.23 now includes these diagnostics. The full candidate suite passed
389 native tests (ten ignored) and all 34 isolated frontend test files. Packaging,
local upgrade, two launches, persisted startup events, and clean exits passed;
see [RELEASE_V0223_QUALIFICATION.md](RELEASE_V0223_QUALIFICATION.md) for preservation
checks, source/hash provenance, and publication verification.

macOS publication supports an explicitly labeled CI-qualified preview via
`publish-macos.yml` (`preview=true`). It records no physical-test attestation,
publishes a separate non-Latest prerelease, and retains artifact/hash/source
provenance and public launch checks. Stable publication still requires the
physical checklist. Documentation/publishing-only commits may follow a candidate;
application, dependency, and build-workflow changes require a new candidate.
See `.github/workflows/MACOS_RELEASE.md` for dispatch and remaining limitations.
The `v0.2.19-macos` preview packages the #42 callback change; build
`36790029640` and published-asset smoke test `36790877680` passed. It remains
unqualified for physical microphone capture and the reporter's device. The
Windows v0.2.20 release is documented in
[RELEASE_V0220_QUALIFICATION.md](RELEASE_V0220_QUALIFICATION.md) for Windows build,
hardware-capture, installed-upgrade, and public updater verification.
For current downloads, use the [platform links in the README](../README.md#download).
The Windows, macOS and Linux v0.2.24 updates have separate release pages.
The `v0.2.20-macos` follow-up packages explicit worker shutdown and short-gap
source recovery for #42. Apple Silicon build `36876715270` passed all 22 worker
and pipeline regressions plus bundle/launch checks; public smoke test
`36878960910` passed. See [RELEASE_V0220_MACOS.md](RELEASE_V0220_MACOS.md) for
provenance. Physical recording and live-transcription confirmation remain open.
The Windows VirusTotal submission normalizes CRLF checksum manifests before
filename matching and Linux checksum verification.

Live system-meter warnings are documented in
[SYSTEM_AUDIO_LEVEL_ADVICE.md](SYSTEM_AUDIO_LEVEL_ADVICE.md).

See [PR39_INTEGRATION.md](PR39_INTEGRATION.md) for capture-readiness, setup
gating, quiet-speech and meeting-scoped speaker-edit recovery corrections.

### Live transcription crash evidence

After an unexpected exit, reopen the app and choose **Save ZIP** in the
crash dialog. Review `report.json` locally. **Send Report** saves the same ZIP
and opens a public GitHub issue; attaching it manually uploads it. **Ignore**
dismisses the report. If the prompt cannot open, the next native session
stores the newest recovered report locally in `<data>/crash-reports/pending.json`.
Another unclean exit can replace it. No ordinary log, dump or data directory is
needed for this report.

In schema 2, `diagnostics.liveTranscription` is optional. It describes the
last serial live worker sampled, which may already have finished. Compare
`phaseSinceMs`, `lastSuccessMs` and `lastErrorMs` to `diagnostics.elapsedMs`.
Waiting for input can be normal. `transcribing` includes preparation and the
engine call; success can include a silent skip, and `audio_too_short` can be
expected. Errors are categories, not messages. The snapshot is best effort:
fast transitions, queued events or failed writes can leave older or missing
state. An incomplete phase is not a diagnosis. No native exit code is inferred
from a stale marker. Startup-only, WebView and offline inference hangs can
still fall outside this evidence.

Run `cargo test -p meetily --lib -- diagnostics::tests crash_report::tests audio::transcription::worker::tests`
with native prerequisites. Coverage includes bounded retention, worker
replacement and cancellation, older journals, malformed categories and
allowlist-only ZIP recovery.

Local Windows qualification used an isolated offline Rust harness with the
production worker, journal, rollover and ZIP writer, stubbed Tauri/DB/model
dependencies and synthetic samples. A child completed 500 calls, hit a simulated
engine error, entered another call that never returned and exited without
cleanup. On `bf5fca09` the ZIP ended at completed recording start (4 ms).
With the change it showed completed live engine init, success at 23 ms,
`engine_failed` at 85 ms and `transcribing` since 321 ms at the 2,029 ms
sample. No dropped or evicted events, no synthetic private strings in either
ZIP, and no report after clean shutdown and a fresh launch. All 17 harness
tests passed. The full native build hit MSBuild's path length limit in
`whisper-rs-sys`; repeat in a short build path before release. This does not
qualify real hardware, model inference, installed WebView or the reported exits.

Follow-up: a Windows harness denied replacement of `session.json` after pending
report creation, then exited the child without cleanup. Retrying now exports
the identical diagnostics; a clean exit plus dismissal leaves no new report.
`UpdateDialog` can prepare a restart during recording. A synthetic call to
prepare and resume, followed by another live worker transition and abrupt
exit, exported `speaker_lookup` on the new clock. Both retry and resume ZIPs
lacked diagnostics before the fix. All 19 focused harness tests passed, using
temporary paths and synthetic metadata, without installing an update. A hard
exit while crash reporting is deliberately suspended remains undetected.

### Transcript search and desktop UI

`database/repositories/{person,transcript}.rs` use transcript `rowid` as the
last tie-breaker before global search limits, per-meeting snippet selection,
and mapped person excerpts and context. Existing time priorities, person
links and final ranking still apply. Native `search_ties_` tests cover equal
and missing times with and without a meeting index and `ANALYZE`. Row order
applies to the saved turns; retranscription can replace them.

Frontend paths here are relative to `frontend/src/`.

- **Startup and navigation.** Both Tauri configs open `/` (`app/page.tsx`).
  `HomeDashboard` shows upcoming or recent meetings and open action items.
  The page runs `useTranscriptRecovery` when the separate recovery gate opens
  and swaps in `recording/LiveSession` during capture. The shell uses the device
  snapshot to gate Start and mounts automatic export after onboarding. New recording opens the ready screen;
  notification starts go through `lib/recording-launch.ts`. Away from `/`,
  `MainContent` reserves a row for `RecordingPill` above page actions.
  `Sidebar/index.tsx` keeps the blue **Meetily · Actually Free** text button
  (About) separate from Collapse. The prior 16px wordmark and installed Windows
  checks were for v0.2.18; the current UI has browser-only qualification.
  Native [database upgrades](../ARCHITECTURE.md#desktop-database-upgrades)
  run before the WebView can open the library.
- **Layout.** `useSidebarSize` in `Sidebar/SidebarProvider.tsx` publishes
  `--af-sidebar-width` without updating meeting-list consumers on every drag.
  `useCompactChrome.ts` reserves room for the record card. `MainContent` defines
  the `workspace` container; `pane-md` and `pane-lg` in `tailwind.config.js`
  refer to 44rem and 54rem of remaining space. The live panel docks when the
  workspace can hold a 480px transcript and a 340px panel. Its compact overlay
  makes the covered transcript inert and returns focus to the toggle on Escape.
- **Appearance.** `lib/app-theme.ts` reads `meetily_theme` before paint.
  General and command search share the English/Simplified Chinese option
  labels through `useThemePreference`. `useAppTheme` gives BlockNote and
  notifications the resolved palette. Midnight remains the default; Vanilla,
  Charcoal, and Deep Night are explicit choices. Deep Night uses the cool
  near-black surfaces from Windows v0.2.25 (`47a8494e`) with updated contrast.
  System follows the OS (Vanilla in light mode, Midnight in dark) and passes
  `null` to the native window theme. One storage listener per window syncs the
  minibar and main window. `app/globals.css` owns both the live and preview
  palette colors, focus, atomic theme changes and reduced motion. Use
  `lib/motion.ts` for imperative scrolling.
- **Compact recorder frame.** Native `minibar.rs` creates a transparent
  680×72 logical-pixel window and sets a rounded Win32 region using the
  physical client dimensions after stripping the window frame. It refits
  with the size and scale from Windows DPI-change events. `app/minibar/page.tsx`
  draws the entire recording or paused border 3 CSS pixels inside that clip
  to leave room for CSS and Win32 edges rounding to different physical pixels.
  Drag remains on the bar surface; recording commands, polling and native
  window ownership are as described in [capture startup](CAPTURE_STARTUP.md).
- **Compact recorder settings.** The gear replaces the visible audio lanes
  inside the existing frame. Stop, Pause/Resume, Expand and the timer stay
  available; hidden meters remain mounted. Escape closes settings and returns
  focus to the gear. **Bar opacity** stores 70–100% in 5% steps (default 100%)
  under `meetily_compact_bar_opacity` in the WebView's local storage.
  `app/globals.css` applies it once to `.af-minibar-frame`, so the solid theme
  fill, outline, status, controls and keyboard focus composite together over
  the desktop. At lower opacity, the small Recording and Paused labels blend
  toward the theme's main text color for contrast within the same layer. The
  page remains transparent. The knob and controls do not start a window drag.
  English and Simplified Chinese use the same controls and preference keys.
  `minibar.rs` owns **Always on top**. New windows take the locally stored
  flag before showing (default on). `compact_bar_pin` is scoped to the issuing
  compact WebView and checks the lifecycle generation. It confirms the native
  change before atomically replacing `compact_bar_pin` in the install-local
  data directory. A failed save restores the previous flag; the frontend
  rereads the actual value and shows the failure. Other recording operations
  do not read these settings.
- **Settings.** General keeps appearance and the local display name available
  during native reads. `ConfigContext.loadPreferences()` caches notification
  settings and `recordingsLocation` separately; a retry skips successful
  reads and a late response cannot overwrite a new folder choice. Only
  toggling Notifications writes the start/stop flags. `RecordingSettings`
  offers Retry when it cannot read whether audio is saved. Folder and Save
  audio changes go through `lib/recording-preferences.ts` to merge with the
  current device and capture scope. Failed switches revert to the last
  confirmed value. `hooks/useUserName.ts` publishes local name changes to
  open views; the underlying microphone label remains `You`.
- **Library.** `app/meetings/page.tsx` (`/meetings`) and the rail share
  `SidebarProvider`'s `api_get_meetings` results. The newest fetch wins;
  unchanged rows retain identity. Loading, retry and empty states are separate.
  `useMeetingList` owns selection, range order and renaming per list;
  `meetings/MeetingRowControls.tsx` restores focus after inline edits. Each
  row mounts its Radix menu on first activation, keeps it for focus return,
  and builds group choices only when the submenu opens.
  Rows stay in the keyboard order. Explicit one- and two-line heights keep
  `content-visibility: auto` from changing scroll length as rows reappear
  after a resize. Initial load and clearing filters still mount all matching
  rows, so very large histories can incur a main-thread pause.
- **Transcripts and playback.** `VirtualizedTranscriptView` renders incoming
  text immediately. Display turns can join consecutive same-speaker fragments
  with gaps of 0–2.5s while retaining member IDs. Review mode keeps individual
  lines. `useAutoScroll` observes content and viewport size. While following,
  the bottom edge owns measurement adjustments, including the transition to
  virtualization at ten turns. Pause holds position; scrolling more than 48px
  from the bottom stops following until the reader returns. `useMeetingAudio`
  publishes recording seconds through `PlaybackClock`; `AudioPlayerBar`
  subscribes to the sample and the transcript subscribes to the active turn
  index. The document and editors stay outside playback frame updates.

**Checks.** Run the isolated Bun suite including `tests/hooks/{app-theme,
meeting-list,live-scroll,playback-clock,live-device-switch}.test.tsx`,
`tests/settings/preferences.test.tsx`, `tests/audio-levels/lifecycle.test.tsx`
and `tests/meeting/transcript-turns.test.tsx`, then standalone TypeScript and Next
build sequentially. Browser checks use a production export, synthetic meetings
and mocked Tauri events. Check each palette at 1280×760 and 800×620, the
700px minimum, keyboard focus (including first and subsequent menu opens),
reduced motion, live following and paused scrolling, split resizing, playback
and background downloads. At 716px with the rail open and 1076px with both
panels open, check that meters and [audio advice](SYSTEM_AUDIO_LEVEL_ADVICE.md)
remain visible in the narrow card. Stress checks
include 265 paged transcript lines and 1,000 meetings. These checks do not
exercise physical capture, model inference, native window decoration or
installed WebView performance.

For appearance and the compact frame, run `tests/hooks/{app-theme,minibar-state}.test.tsx`,
`tests/settings/preferences.test.tsx` and `tests/i18n/{minibar,provider,messages}.test.*`
as separate Bun processes. The production-export Chrome fixture checks the
localized picker/search, persisted selection before paint, dark BlockNote,
and a sibling context changing the compact palette while paused. It checks
recording and paused states at 100%, 125%, 150% and 175% device scale, including
contrast, keyboard focus, and drag IPC. The separate Windows WebView2 fixture
loads the export with simulated recording state and uses the production HWND
shape code. A synthetic 125% → 150% → 125% DPI message sequence verifies both
the client and region resize. Desktop Window Manager captures show that
occluding two physical pixels removes the baseline bottom border at 125%.
The inset bottom border and all four rounded corners passed pixel checks
while recording and paused at 100%, 125%, 150% and 175% WebView raster scale.
The unoccluded baseline kept its bottom border on this setup. These fixtures do
not install the app, move it between actual mixed-DPI monitors, or exercise
capture or audio hardware.

For the compact settings, the Bun minibar tests cover localized controls,
remembered opacity, rejected storage, a pending pin and a failed save.
Chrome checks focus return, pointer and keyboard slider input, drag IPC and
mocked Stop/Pause.
The isolated native fixture verifies that a normal window covers the unpinned
bar, the pinned bar stays above it, and a recreated window uses the saved
setting and rejects stale requests. It also exercises rollback after a
failed preference replacement. The whole-bar opacity check compares matched
production exports on bright, dark and striped synthetic desktops. At 70%
and 125%/150% Chrome scale across the four palettes, sampled contrast was at
least 4.76:1 for Recording/Paused text, 4.99:1 for the timer, 3.28:1 for the
Stop square, and 3.37:1 for the Stop keyboard focus outline. These are
composited pixel samples against the adjacent bar or button surface; contrast
still varies with the desktop behind the bar. In 29 matched Deep Night
WebView2/DWM pairs at 100%, 125%, 150% and 175% raster scale, every sampled
bottom-outline column and all four rounded corners were present, including
with two physical pixels of clipping at 125%.
The native unit test covers the default, malformed values and replacement of
the pin file. Linux window managers may interpret the stacking request as a
hint; compositor behavior outside Windows is not qualified here.

### Local meeting access over MCP

See [LOCAL_MEETING_MCP.md](LOCAL_MEETING_MCP.md) for setup, field permissions,
trust assumptions, protocol limits and qualification. Settings → Assistant
access uses `MeetingAccessSettings.tsx` and the main-window commands in
`frontend/src-tauri/src/mcp_access.rs`. `mcp_access_review` returns an
opaque revision of the chosen fields and selected transcript identities;
approval rechecks it. Only the desktop issues or revokes the time-limited
permission. `frontend/src-tauri/src/main.rs` dispatches
`--mcp-stdio` before desktop initialization; the `meetily-mcp` crate owns
the read-only projections, per-request checks and stdio lifecycle. Keep
the normal startup, migration, global summary search and model paths out
of the client process. Tests: `cargo test -p meetily-mcp`, its opt-in
`official_sdk_stdio` test, native `mcp_access::tests` and isolated
`frontend/tests/settings/{meeting-access,sharing-copy}.test.tsx` groups.

### Speaker colors in transcripts

`speakerUtils.ts` supplies the shared dot/text palette for the live and post-call
virtualized transcript, the live speakers list, the person card and the identify
dialog. The Tailwind scan must include `src/utils`, where the palette class names
are declared, or named speakers can render without a dot or text color in
production. A named person is drawn in their avatar's colour (`colorForName`),
so they look the same in the transcript, the meeting header and their contact
page; their transcript bubbles take a faint wash of it (`.af-speaker-bubble`).
Unnamed voices ("Speaker 2") get palette slots by first-spoken meeting order, so
they stay apart until identified; `You` uses the theme accent. The palette has
eight slots, so meetings with more than eight unnamed voices reuse colors.
The focused `tests/lib/speaker-colors.test.mjs` checks slot continuity and the
contact colour; the Next production CSS output must also contain every dot
palette class.

Labs roadmap features 1, 3, 7, 8, and 12 are mapped in
[LABS_MACWHISPER_FEATURES.md](LABS_MACWHISPER_FEATURES.md). Read it before
changing meeting detection, recorded audio seeking, named voice enrollment,
Whisper silence thresholds, or the clean transcript display. Settings > Labs
holds the switches (`LabsSettings.tsx`, `lib/labs-features.ts`); the Whisper,
voice-profile and Parakeet GPU switches also persist in native app data so they
survive a WebView reload. Each feature also appears where it is used: the
automation switch in Meeting detection, the waveform, slower speeds and
Clean/Verbatim switch in the meeting player, voices on each contact's page and
in the speaker card, and per-app capture (not a Labs feature) in Settings >
Recording and the record card's system audio panel. Named profiles use
WeSpeaker embeddings in Pyannote live sessions and as a separate identity
matcher for Nemotron live and both post-call paths. Nemotron remains the selected
diarizer; its channel numbers never establish persistent identity.

From `frontend/`, run all frontend test files in separate Bun processes. The
portable runner discovers `tests/**/*.test.{js,mjs,ts,tsx}` and fails if any file
fails. CI uses the same command, including optional-download, diarization, Labs,
and audio-level lifecycle tests. Isolation is required: summary-language tests
define a read-only `window`, while meeting-automation tests install their own
window; combining them in one Bun process caused repeated CI failures.

```text
pnpm dlx bun@1.3.10 scripts/test-isolated.mjs
pnpm run build
```

Native tests containing `live_nemotron` cover timeline attribution, retained tail,
history bounds, and the resampled observer clock. With the project's native build
prerequisites configured, use `cargo test -p meetily --lib live_nemotron` and the
appropriate platform feature flags. Windows qualification uses release binaries
and the packaged shared runtime; local `.build-tools/` scripts are environment-
specific conveniences, not substitutes for documenting prerequisites/results.

Ignored real-model tests require `MEETILY_NEMOTRON_MODEL` and
`MEETILY_NEMOTRON_WAV` (16 kHz WAV). The identity test optionally reads
`MEETILY_NEMOTRON_EXPECTED`, a JSON array of `{voice, start, end}` in seconds.
Run with `--ignored --nocapture --test-threads=1`; a normal unit-test pass does
not mean these model tests ran. Use nonprivate fixtures and report synthetic
throughput separately from real-call accuracy and concurrent-ASR performance.

Do not run Next builds concurrently with native commands embedding `frontend/out`
or with standalone TypeScript checking. When using pnpm in this environment,
`PNPM_CONFIG_ENABLE_GLOBAL_VIRTUAL_STORE=false` avoids the known store-layout issue.

| Note | Purpose |
| --- | --- |
| [LIVE_NEMOTRON_AND_PR36.md](LIVE_NEMOTRON_AND_PR36.md) | Live implementation, qualification, limitations, and assessed PR #36 scope. |
| [PR34_NEMOTRON.md](PR34_NEMOTRON.md) | Model provenance, hardening, DirectML qualification, and release numbering. |
| [V0218_DOWNLOAD_FIX.md](V0218_DOWNLOAD_FIX.md) | Async stack-overflow diagnosis; keep large checksum buffers off the future's inline stack. |
| [NEMOTRON_NATIVE_ACTIVATION.md](NEMOTRON_NATIVE_ACTIVATION.md) | Native download/activation lifetime regression and verification. |
| [UPSTREAM_0_4_1_PORTS.md](UPSTREAM_0_4_1_PORTS.md) | Selective upstream integration decisions. |

The public release documented in README is distinct from a local candidate.
Development labels 0.2.18–0.2.20 in historical notes were consolidated into the
0.2.17 candidate after checking GitHub's published 0.2.16. Re-check the actual
release state before future version work; do not treat this historical statement
as a permanently current release number.
