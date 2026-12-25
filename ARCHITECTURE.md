# Architecture Notes

Practical notes on how this app fits together, aimed at someone (or some model)
opening the repo with no prior context. It deliberately focuses on the things
that are **not** obvious from reading the code — the traps, the "why is it like
this", and the places where a reasonable-looking change silently does nothing.

For build commands see [`frontend/build-cuda-env.bat`](frontend/build-cuda-env.bat).

For the recording/speaker implementation's file-by-file ownership, clocks,
worker lifecycle, model activation, and test entry points, also read
[`docs/DEVELOPMENT_MAP.md`](docs/DEVELOPMENT_MAP.md). Repository working conventions
are in [`AGENTS.md`](AGENTS.md); feature qualification and historical notes are
linked from that map.

---

## 1. Shape of the app

A Tauri 2 desktop app. Rust owns audio, transcription, storage and AI
orchestration; a Next.js 14 frontend renders the UI inside the webview. There is
no server — everything runs on the user's machine.

```
Next.js UI  ──invoke()──▶  Tauri commands (Rust)
     ▲                            │
     └──────── events ────────────┘      e.g. transcript-update,
                                          recording-audio-levels
```

The `backend/` directory in the upstream project (Python/FastAPI) is **not used**
and has been removed from this fork.

---

## 2. Audio pipeline

Windows VAD, Parakeet, and diarization share the pinned Microsoft ONNX Runtime
1.22 DLL initialized by `src-tauri/src/onnx_runtime.rs`. `ort/load-dynamic` is
Windows-only; never add a second ONNX runtime dependency. `build/onnxruntime.rs`
verifies exact archive/file hashes and stages the runtime for both packaging and
plain cargo builds. `tauri.windows.conf.json` preserves all fork resources and
adds `binaries/onnxruntime/*`; macOS/Linux resource lists are unchanged.
Record must initialize both source VADs before starting any saver or exposing a
chunk sender. Runtime failures return a distinct startup error, while recording
destination failures remain storage errors. All three source tracks, mute
alignment, and the 800 ms/2,000 ms live/offline policies still apply.

Capture, recording, and transcription deliberately split into parallel paths in
`src-tauri/src/audio/`:

```
mic ─▶ normalize/limit ─┬─▶ mic VAD ─────▶ transcription worker
                       ├─▶ mic.mp4
                       └─┐
                         ├─▶ professional mix ─▶ audio.mp4 (playback)
sys ───────────────────┬─┘
                      ├─▶ system VAD ───▶ transcription worker
                      └─▶ system.mp4
```

### The mixed-audio trap ⚠️

Current live transcription receives **separate mic and system VAD segments**.
Mixing is only for `audio.mp4`, the user-facing playback track. Do not collapse
live STT back onto that mixed track: overlapping system speech can mask the
local user even when `mic.mp4` clearly contains their voice.

The old mixed-chunk `device_type = Microphone` placeholder can still appear in
legacy/import paths and must never be interpreted as speaker identity. Current
live source chunks preserve their actual capture source; final identity
refinement still comes from diarization (§4).

### Live audio levels

`pipeline.rs` computes per-source RMS/peak *before* mixing and emits them as
`recording-audio-levels` events (~25/sec per source), which drive the meters in
`RecordingControls`.

Mic and system speech use separate VAD instances. The mic path is intentionally
more permissive (`0.20/0.10`) than hot digital loopback (`0.50/0.35`). These mic
values were calibrated against the retained Logitech G733 track from the
"Vehicle Trade-In Discussion" failure: `0.42/0.30` and `0.30/0.20` found zero
speech, while `0.20/0.10` recovered 8 plausible segments / 16.9 seconds. Before
VAD, mic loudness normalization targets -20 LUFS, limits automatic gain to
0.5x-2.0x, smooths gain changes, and applies the user's gain before one final
-1 dB limiter. Do not move user gain after that limiter or restore unbounded
normalization; retained mic tracks showed hard 0 dBFS clipping under that design.

Microphone and system gain are separate persisted Rust-owned values. System
gain is applied once before source meters, system VAD/transcription, retained
`system.mp4`, and playback mixing. Over-range chunks are attenuated to a -1 dBFS
peak while preserving waveform shape, sample count, and source timing. Repeated
limiter activity is included in `recording-audio-levels` so both recording
windows can warn that the system gain or playback volume is too high. Do not
reimplement either gain only in the webview or in the final mixer.

Note: the webview **cannot** capture system audio itself, so browser-side
`getUserMedia` visualizers can only ever show the microphone. That is why the
levels come from Rust.

### Source-specific mute

Live microphone and system-audio mute are independent of each other and Pause.
Rust owns both atomic mute states, and the main window and separate minibar
recover them through `get_recording_state` plus their source-specific change
broadcasts. Capture streams stay open; muted-source samples are replaced with
zeros before levels, VAD, retained source tracks, and the mixer. Normal-sized
silent chunks must keep flowing so the other source remains live and
`mic.mp4`, `system.mp4`, and `audio.mp4` retain the same timeline. Never
implement either mute by dropping callbacks, stopping a device, or only hiding
the frontend meter.

### Live segmentation and shutdown invariants

- Live VAD redemption is 800 ms. Offline retranscription uses 2,000 ms because
  it has no live-latency constraint.
- Some capture backends suppress callbacks throughout exact-zero silence. Live
  inactivity is tracked per source; after 800 ms Rust force-finalizes only that
  source's active utterance without synthesizing audio. It then replaces the
  Silero session to release internal history and offsets the fresh session's
  timestamps onto the continuous meeting timeline. Do not use wall-time-sized
  silence buffers or one shared mic/system activity clock.
- Every window, including exact zero-filled padding, must handle the segments
  returned by `ContinuousVadProcessor`. Speech-end commonly arrives during the
  trailing silent window; discarding that return drops the whole utterance.
- Whisper's current `confidence` is text-length-derived, not a token
  probability. It is diagnostic and must not filter short valid phrases.
- A non-48 kHz capture resamples in fixed 512-frame blocks, and rubato holds
  back its filter delay until more input arrives. `AudioStream::stop` calls
  `AudioCapture::drain` after the backend stops (and its worker drains) and
  before `RecordingState::stop_recording` clears the pipeline sender. Each
  callback holds the capture gate for its whole run. The drain closes the gate
  to later callbacks and reports an incomplete tail if DSP still owns it instead
  of blocking Stop. The drain emits the partial
  block and delay frames once, capped so total output is
  round(input frames × 48000 / rate), with the last callback's timestamp and
  mute state. A timed-out capture worker skips the drain.
- During shutdown `RecordingManager` is temporarily outside its global slot.
  The transcript listener owns a cloned shared segment handle so final events
  remain writable until the worker finishes.
- Timed-out workers are aborted and awaited before listener removal and model
  unload. Dropping a Tokio `JoinHandle` only detaches it.
- Transcript-only sessions still write their final segment vector even when
  audio auto-save is disabled.

### Compact recording bar ownership

The floating bar is a separate `minibar` webview, so it cannot share React
recording state with `main`. Rust owns its lifecycle in `src-tauri/src/minibar.rs`:

- `MINIBAR_LIFECYCLE` serializes create/hide/destroy transitions because Windows can
  report one minimize through more than one observer.
- A new bar is built hidden; Rust hides `main` before showing the bar so both
  control surfaces never flash onscreen together.
- `recording_commands::stop_recording_inner` is the only native stop owner and
  the only source of `recording-stop-complete`. A minibar-origin Stop hides the
  bar immediately after claiming `IS_STOPPING`, then Rust destroys it after the
  command returns so Tauri can safely send the IPC response. Tray and frontend
  code must not emit a second completion event.
- Only Stop originating in the minibar restores the main window it hid. A tray
  or already-visible main-window stop must not steal focus.
- The minibar polls Rust `RecordingState.active_duration` every 500 ms rather
  than incrementing a webview-local timer. This keeps it aligned across startup
  delay, duplicate minimize events, and pauses. `recording_duration` is only a
  compatibility fallback.

Do not restore cross-webview stop-request events, elapsed-time reseeding, or a
frontend close fallback. Those mechanisms caused zombie bars, frozen
`Finishing` states, timer resets, and duplicate post-processing.

Dragging uses one bubbling mouse handler that excludes buttons and their children,
plus a minibar-only `core:window:allow-start-dragging` capability. Container-only
`data-tauri-drag-region` attributes miss child targets in Tauri's native handler.

### Windows runtime ownership

The workspace pins a vendored `tauri-runtime-wry` 2.11.4 through the root
`Cargo.toml`. A v0.2.12 long-recording crash matched the upstream Windows
`Rc<EventLoopRunner>` clone/drop race: ordinary background IPC traffic can
corrupt the event-loop reference count. This is not fixed by slowing the
minibar timer, changing transcription models, or replacing Tao's `Rc` with
an `Arc` while ignoring thread-affine destruction.

The Windows patch keeps the strong target owner inside the non-Send `Wry`
runtime; cloned contexts hold private atomic weak references. Only UI-thread
dispatch upgrades them, monitor queries are routed to that thread, and the
owner expires before native-loop destruction, including panic unwinding.
Windows display handles borrow no data. Non-Windows behavior is unchanged.
Windows runtime `tracing` is deliberately rejected because its separate
`ActiveTraceSpanStore` still contains another cross-thread `Rc`.

See `vendor/tauri-runtime-wry/PATCH.md` for provenance, regression commands,
scope, and removal criteria. Do not remove this override on a version bump
without verifying an equivalent upstream ownership fix. Short native stress
tests do not establish multi-hour recording/minibar stability. For v0.2.14 the
reporting user approved release after a successful patched-build trial so far;
its duration is unconfirmed and no completed multi-hour soak is claimed.

---

## 3. Where things are stored

This fork is install-local on Windows and Linux. On macOS, core writable data is
under `~/Library/Application Support/Meetily`; Tauri plugin stores use the app
identifier directory `~/Library/Application Support/com.meetily.ai`. Both are
outside the signed `.app`, because writing inside that bundle invalidates its
signature.

`src-tauri/src/paths.rs` is the single source of truth:

| What | Where |
|---|---|
| Database, templates, models, file-backed settings | Windows/Linux: `<exe dir>/data/…`; macOS: `~/Library/Application Support/Meetily/…` |
| Tauri plugin stores (recording preferences/onboarding) | macOS: `~/Library/Application Support/com.meetily.ai/…` |
| Bundled diarization models | The platform app bundle's `resources/diarization/` directory |
| **Audio recordings** | Windows: `%USERPROFILE%\Music\meetily-recordings\<meeting>`; macOS: `~/Movies/meetily-recordings/<meeting>` |

Two gotchas:

1. **Recordings are the exception.** They follow the user's configured
   recordings folder (`audio/recording_preferences.rs`), *not* the data root,
   and they are **`.mp4`, not `.wav`**. New recordings retain aligned
   `audio.mp4` (mixed playback), `mic.mp4` (local user), and `system.mp4`
   (remote/computer audio). Code that looks for playback must prefer
   `audio.mp4` — see `diarization::find_meeting_audio`.
2. `paths.rs` always uses the OS data directory on macOS. Windows and Linux fall
   back there if the install directory isn't writable.

Recording-folder creation is intentionally collision-safe. Sanitized titles are
not unique, so `audio_processing.rs` creates the directory atomically and adds a
suffix if it already exists. The configured custom recordings root must flow
through `RecordingManager` into every saver; falling back to the default root at
save time makes Settings appear to work while files go elsewhere. The short-take
discard command canonicalizes paths, rejects every allowed root itself, and only
deletes descendants of the configured, default, or legacy portable roots. Keep
the equality rejection separate from descendant checks because roots may be
nested.

The native folder picker persists a destination only after it can be created and
written. On macOS, validation must reject the `.app` bundle and every descendant
before creating anything so a writable user-installed application cannot
invalidate its signature.

Required mixed-audio failures are not allowed to fail silently. FFmpeg process
failures, timeouts, and missing mixed outputs propagate through
`RecordingManager` into the `recording-stop-complete.audio_save_error` payload.
The frontend keeps the transcript flow running and shows a ten-second error
toast. Empty or failed optional mic/system tracks are currently logged and
omitted because either source may remain silent for a whole meeting. Concat
demuxer list entries use `ffconcat_file_line`; raw absolute paths are unsafe
because an apostrophe in a custom root or user name terminates FFmpeg's quoted
path.

A one-time migration (`paths::migrate_legacy_data`) copies data from the old
Tauri app-data location on first run so upgrading users keep their history.

### Crash reports

`src-tauri/src/crash_report.rs` writes a small session marker under
`<data>/crash-reports`. A marker left behind after process termination becomes a
pending unexpected-exit report on the next launch; the panic hook also writes a
source-relative location and anonymous fingerprint. Clean shutdown removes only the current session's
marker. This detects abrupt exits without trying to allocate a ZIP inside a
failing process. If failures repeat before the prompt is resolved, the newest
failure replaces the older pending report.

After onboarding is resolved, `app/layout.tsx` checks for that pending report
before mounting the application provider tree. This prevents service probes,
meeting loads, and transcript/audio recovery from running behind the prompt.
The dialog has exactly **Send Report**, **Save
ZIP**, and **Ignore**. Send Report creates the same local ZIP and opens a
prefilled public GitHub issue for manual attachment because the project has no
report-upload server; nothing is uploaded automatically.

The in-app ZIP is deliberately allowlist-only: crash classification/time,
version/backend, OS family and major version, architecture, bucketed CPU core
count, rounded memory size, source-relative panic file/line details, and a
panic-location fingerprint. Schema 2 also includes a bounded, content-free
lifecycle timeline and active operations recovered from the failed native session.
`diagnostics.rs` owns the typed stage/outcome allowlist, 128-event queue/ring,
32-active-operation cap, relative millisecond timings, and dropped/evicted counts.
A dedicated thread atomically persists snapshots; producers never wait for queue
capacity or do disk I/O. Active stages get a one-second elapsed-time heartbeat and
one `slow` marker after 15 seconds (not proof of a deadlock). An unfinished span
is `interrupted` on unwinding/cancellation; an abruptly killed process leaves it
active in the last persisted snapshot. Completed/failed outcomes reflect Results.
Native runtime checks, Parakeet/Whisper init/load, STT memory preparation, both
recording start paths, lifecycle-lock waits, device/model checks, live diarization,
capture startup/shutdown, final transcription drain and audio save are instrumented.
For [#88](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/88), the timeline
also covers the post-Stop SQLite commit in `api_save_transcript`
(`recording_transcript_commit`), the main-window Stop notification path
(`recording_stop_notification`, including a disabled notification), and the
deferred compact recorder close request (`recording_compact_cleanup`). The last
marker only covers the Tauri request, not completion inside WebView2.
Built-in generation records `builtin_helper_check` (reuse or launch the child),
`builtin_helper_write` (write and flush its stdin), and `builtin_helper_reply`
(await one stdout line). A completed check does not confirm model load. A
completed reply means a line reached the desktop, before JSON validation and
summary commit. A failed reply records a read error, EOF or timeout; one still
active at the last sample can include time spent waiting for inference. Neither
identifies which process failed or the reason for a desktop exit.

Snapshots are session-keyed and folded into pending.json before a new session starts.
Only prune old journals after replacing the session marker: an interrupted launch
can retry recovery from the same marker. A local-only SHA-256 digest of the
random session ID in `pending.json` lets that retry reuse the frozen report
even if `panic.pending.json` was already consumed. A different session or new
panic supersedes it. Panic cleanup must succeed before marker replacement;
the digest is excluded from the dialog and ZIP.
Legacy schema-1 pending reports remain readable. No frontend IPC payload, raw error,
model filename or device label is accepted by the journal.

Between Start and Stop, `audio/transcription/worker.rs` tracks engine acquisition
as `live_transcription_init`. The serial worker publishes a single optional
`diagnostics.liveTranscription` snapshot: worker operation ID, engine family,
phase, phase start, last successful chunk call and last error time/category.
`elapsedMs - phaseSinceMs` measures time in that phase at the last sample,
not time to crash. All times use the same session-relative clock. The engine
family is distinct from the selected app backend and does not prove GPU use.
The journal copies the latest state at existing events and on its one-second
tick, skipping unchanged idle/terminal states. No per-turn event stream or
capture callback is involved. New workers replace old state; a late old
worker cannot update its replacement. The in-memory slot follows the worker
across a failed update's `prepare_for_app_restart` / `resume_crash_session`.
Only a still-active phase carries forward, starting at zero on the replacement
clock; prior results and terminal workers are discarded. No session marker
exists while suspended. See [qualification and interpretation](docs/DEVELOPMENT_MAP.md#live-transcription-crash-evidence).

Coverage: native tests exercise bounded retention/overflow, slow and unfinished
operations, session isolation, stale-session ZIP recovery, schema-1 compatibility,
and rejection of unknown stage strings. The #88 fixtures exercise an unfinished
helper reply and completed post-Stop stages in a stale-session ZIP, discarding
an unexpected payload field. A model-free subprocess fixture checks that leaving
the parent waiting on stdout is visible in the journal and terminating only the
child records a failed reply while the parent receives the ordinary I/O error.
The focused Windows CPU library run passed 77 tests (one opt-in simulated-clock
test ignored), including those fixtures, the capture/Stop saver checks, transcript
commit tests, and recovery of a pending summary with its previous result retained.
The reported v0.2.26 desktop exits are still unattributed: the first report shows
completed native recording shutdown and intact SQLite rows; the second's stderr
ends during helper generation, without a desktop panic, exit code or dump.
The fixtures do not reproduce either installed-app exit or qualify Vulkan,
WebView2, capture hardware or model inference. Persistence is best effort: abrupt
exit can lose queued events, disk/thread failures can leave no journal, and frontend-only
hangs or uninstrumented work remain outside this timeline. These diagnostics do
not establish the cause of #67 or fix its reported freeze. The ZIP still
never includes ordinary logs, recordings, checkpoints, transcript/summary data,
meeting identity, SQLite/WebView/settings storage, credentials, usernames,
hostnames, or device names. Do not replace it with the much broader manual
`scripts/collect-meetily-crash-diagnostics.bat` support bundle.

---

## 4. Speaker diarization ("who spoke when")

The default remains the bundled Pyannote/WeSpeaker pipeline described below.
Settings also offers optional **Nemotron-3** for live labels and post-call **Auto-detect**. An
explicit speaker count is available only when Pyannote is selected. Nemotron
always auto-detects, ignoring stale count requests without switching engines;
never simulate a count by truncating its eight output channels. The live engine
is selected at recording start. Pyannote uses the existing per-turn embedder;
Nemotron receives continuous resampled system audio through the observer in
`vad.rs`, before VAD removes silence. `live_nemotron.rs` owns a dedicated inference
thread, bounded input queue, and recording-relative speaker timeline. Do not feed
concatenated VAD speech turns into its streaming state. Microphone audio remains
`You`. Closing streaming input drains and flushes audio; releasing the timeline
waits until transcription processing finishes. See the development map for timing
units, overload behavior, and the distinction between `finish()` and `stop()`.

`diarization/nemotron.rs` adapts the attributed MIT-licensed Sortformer reference
under `diarization/sortformer/` to the shared ONNX Runtime. Windows bundles the
DirectML-enabled runtime and pinned DirectML redistributable, with an absolute-path
dependency preload. Nemotron attempts DirectML on adapter 0, using sequential
execution with memory patterns disabled, then recreates a CPU session if GPU
session initialization fails. VAD and Parakeet retain CPU sessions. Its native
feature extraction differs from Parakeet's `nemo128.onnx`; never substitute that
preprocessor. Preserve per-speaker activity, lookahead, and speaker-aware cache
compression. Rolling recent history alone cannot retain a long-absent speaker.
Weights and their license download from a pinned revision with exact size and
SHA-256 checks. Both downloaded and manually supplied models are verified before
loading. The code license ships with the bundled diarization resources.

Diarization updates speaker labels only, in one transaction. It must never
delete split rows, shorten the original text, or infer sentence timestamps from
character/byte proportions. Unknown local-user identity remains unknown; arrival
order or the longest speaking duration is not evidence of "You".

Implemented from scratch on the ONNX Runtime already in the build (`ort`),
deliberately **not** by linking sherpa-onnx — that would pull in a second
onnxruntime and risk duplicate-symbol failures at link time.

`src-tauri/src/diarization/`:

| File | Role |
|---|---|
| `dsp.rs` | WAV reader + Kaldi-compatible 80-dim log-mel fbank (Povey window, pre-emphasis 0.97, HTK mel, per-utterance CMN) |
| `models.rs` | pyannote `segmentation-3.0` (7-class powerset) + WeSpeaker ResNet34 embeddings + VBx LDA transform; includes a minimal `.npz`/`.npy` reader |
| `clustering.rs` | Agglomerative clustering, cosine distance, average linkage |
| `mod.rs` | Offline pipeline + Tauri commands |
| `online.rs` | Live engine selection and Pyannote/WeSpeaker per-turn clustering |
| `live_nemotron.rs` | Continuous Nemotron worker, timeline lookup, and shutdown lifecycle |
| `download.rs` | Repair-path model download from the project's own GitHub release |

### Offline pipeline

1. New recordings load `mic.mp4` and `system.mp4` independently. The mic track
   is deterministically the local user; only system audio is clustered into
   remote speakers. Older meetings fall back to mixed `audio.mp4` plus the
   enrolled user voiceprint. Decode/downmix/resample inputs to 16 kHz.
2. Slide a 10 s window; run segmentation; decode the powerset output into
   per-frame activity for up to 3 *local* speakers.
3. Embed each local speaker's audio in each window.
4. Cluster embeddings globally → *global* speaker identities.
5. Merge adjacent same-speaker regions.

The mic track updates `<data>/voiceprint/user_voiceprint.json`; live
Pyannote diarization seeds the user centroid from that profile on later calls.
Overlapped speech remains excluded from embeddings, but overlap timing is
retained. Transcript rows can carry combined labels such as
`You + Speaker 1` rather than being forced to one voice.

Two non-obvious refinements, both from real failure cases:

- **Overlapped speech is excluded from embeddings.** Powerset segmentation
  assigns simultaneous frames to *every* active speaker; including them blends
  two voices into both embeddings.
- **Only turns ≥1.5 s may define a cluster.** Short fragments (usually speech
  clipped by a window edge) have noisy embeddings and used to spawn phantom
  speakers. They are still labelled, by nearest centroid.

### Calibration, and its limits

`DEFAULT_THRESHOLD = 0.60`, chosen by measurement against recordings with known
speaker counts, not by guess:

| Recording | Truth | Auto |
|---|---|---|
| Solo presenter | 1 | 1 ✅ |
| Team call | 5 | 5 ✅ |
| Panel | 6 | 8 |
| Interview | 3 | 2 |

**A single threshold cannot fit every recording** — how far apart two voices
land depends on mic, codec and room. The chosen value never invents speakers in
single-speaker audio, which is the worst failure mode. When the count is known,
passing `num_speakers` bypasses the threshold and resolved *every* test case
exactly. The post-call dialog therefore recommends an entered count, but offers
threshold-based **Auto-detect** when the user does not know it.

A silhouette-based automatic speaker-count search was tried and **removed** — it
consistently preferred the maximum candidate count and did worse than a fixed
threshold. Don't re-add it without evidence.

### Headless evaluation

Diarization can be evaluated without launching the GUI:

```bat
set DIARIZE_WAV=C:\path\to\audio.wav
set DIARIZE_MODELS=frontend\src-tauri\resources\diarization
build-cuda-env.bat test diarize_sample
```

Optional: `DIARIZE_SWEEP=0.55,0.60,0.65` (threshold sweep in one process),
`DIARIZE_SPEAKERS=4` (force count), `DIARIZE_DIAG=1` (embedding-distance
histogram — should be clearly bimodal if features are healthy).

Roughly 80× realtime on CPU.

---

## 5. Transcript rendering (frontend)

The most error-prone area in the codebase, because of duplicated components.

```
live screen        → app/_components/TranscriptPanel.tsx        ─┐
                                                                 ├─▶ VirtualizedTranscriptView
meeting details    → components/MeetingDetails/TranscriptPanel  ─┘
```

Two traps, both of which have bitten:

1. **Two components named `TranscriptPanel`.** Editing the wrong one compiles
   and does nothing visible.
2. **Three separate transcript→segment converters**, and every one must copy
   `speaker` or labels silently vanish on that screen:
   - `app/_components/TranscriptPanel.tsx` (live)
   - `components/MeetingDetails/TranscriptPanel.tsx` (non-paginated)
   - `hooks/usePaginatedTranscripts.ts` (paginated)

(A third, unrendered `components/TranscriptView.tsx` used to exist and caused
exactly this confusion; it has been deleted along with `SettingTabs.tsx`,
`CustomDialog.tsx` and the never-compiled `src-tauri/src/audio_v2/`.)

The label also has to survive the Rust side: `MeetingTranscript` must include
`speaker`, and every place constructing it must set it.

`components/meeting/MeetingDocument.tsx` renders the complete stored Markdown
(`completeSummaryMarkdown` in `lib/summary-markdown.ts`) as its authoritative summary.
English-keyword action/topic shortcuts are supplemental only; never make them the
sole visible representation, because custom and non-English headings do not map
reliably to those buckets. Preserve Markdown whitespace, nesting, and table syntax.

### Stable speaker colors

`VirtualizedTranscriptView.tsx` owns identity colors for both screens. `You` and
labels ending in `(You)` normalize to the same reserved blue, right-aligned user
identity. Blue is excluded from remote colors: Speaker 1 is purple, Speaker 2
emerald, followed by amber, pink, and cyan. Dot and text colors share one index
function, and normalized identity is also used when adjacent turns merge.

### Global search and durable people

`GlobalSearchDialog.tsx` is the single global search surface. The expanded
sidebar field, collapsed Search icon, and `Ctrl/Cmd+K` dispatch/open that same
dialog; the old sidebar-only meeting filter has been removed. It invokes
`api_global_search`, which returns typed `person`, `meeting`, `transcript`, and
`summary` rows. Summary matching parses only user-visible markdown/BlockNote/
legacy content, never raw JSON or hidden `english_cache`. `/person?id=...` is a
query-driven static route because local SQLite people cannot be known during a
Next static export.

The migration `20260811000000_add_people.sql` adds:

```text
people(id, display_name, normalized_name, notes, created_at, updated_at)
person_speakers(person_id, meeting_id, speaker_label)
```

Identity is explicit through `person_speakers`; never infer one person from
`Speaker N`, capture-source placeholders (`mic`, `system`, etc.), `Guest`, `You`,
or combined overlap labels. Existing custom labels are backfilled and exact
normalized names auto-link across meetings. A meeting-local rename must split a
shared profile when the new name is not already a known person; it must not
silently rename that person in every other meeting. Removing a name deletes the
mapping and restores the lowest available `Speaker N` label. Blank Save and the
explicit **Remove name** action share this operation.

Retranscription replaces transcript rows in one transaction and carries forward
overlapping manually named ranges. Existing meeting-level people mappings are
retained. Meeting deletion explicitly removes its mappings and prunes orphan
people even if SQLite foreign-key enforcement differs across legacy databases.

Person Q&A is loaded in Rust by `ask_person`; React never supplies its own
corpus. Context contains only the person's mapped messages plus user-visible
summaries for those meetings, is capped conservatively at about 24,000
characters, treats source text as untrusted, and asks for meeting/date/time
citations. Cloud model selections receive that selected context, which the
profile UI discloses; local providers keep it on-device.

### Desktop database upgrades

SQLx hashes the raw SQL bytes. Issue [#87](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/87)
reported that Windows v0.2.26 embedded LF for all ten 2025 migrations while
some older Windows libraries recorded the CRLF variants. The two full
SHA-384 checksums for each version match the v0.2.26 source with only the line
endings varied; stock SQLx stops at `20250916100000` on that history.

Keep released SQL immutable. `.gitattributes` pins every desktop migration to LF,
and the desktop build rejects CRLF left over in older checkouts or introduced
by an editor. Refresh those files to LF before rebuilding. New migrations use
the same rule without individual attribute entries.

Existing databases, fresh setup, and staged legacy imports all pass through
`DatabaseManager::new` in `frontend/src-tauri/src/database/manager.rs`. It
validates the applied history inside an immediate SQLite transaction and
accepts alternate checksums only for the exact, version-specific pairs in
`manager/migration_checksums.rs`: the ten 2025 migrations and the previously
supported `20260811000000_add_people`. For the people alias it also checks the
released table/index definitions, including the later workspace columns.
It updates only the checksum fields for those known pairs. SQLx then runs
its normal validation and pending migrations. A dirty history, unrecognized
version or mismatched checksum aborts startup. A pending migration failure
rolls back the repairs as well as the pending SQL. The MCP reader remains
read-only and does not perform this upgrade.

The Windows CPU native run passed all 33 selected tests (11 database manager
and 22 automatic export/import tests). The manager fixtures use disposable
SQLite databases and synthetic data. They cover the original SQLx error,
CRLF/LF/mixed release histories, fresh and repeat startup, staged import
without changing its source, preservation of meeting data/history, and
refusal or rollback on unexpected history, schema, or SQL. These fixtures do
not launch an installed application or exercise a reporter's database.

### Automatic post-call pipeline

`source=recording` displays the choice in `PostCallProcessingDialog.tsx`.
Admitted work belongs to the [native retranscription queue](docs/RETRANSCRIPTION_QUEUE.md):

```text
save live meeting and retained tracks
  -> ask for total speakers (exact count recommended; Auto-detect optional)
  -> either keep saved live rows or queue ASR and the selected speaker engine
  -> process retained source tracks independently when both are available
  -> commit the replacement and refresh the matching view
  -> identify speakers and commit labels, then refresh the matching view again
  -> if Auto Summary is enabled, summarize fresh SQLite transcript rows
  -> otherwise leave the summary empty for manual generation
```

Enhanced retranscription must carry retained-track provenance into every new
row: mic speech starts as `You`, system speech starts as `Guest`, and mixed-only
fallback speech remains unlabeled. The later dual-track diarization pass may
refine `Guest` to `Speaker N`, but it must not erase the deterministic mic
identity when segmentation finds only part of a short utterance. When source
speech overlaps, canonical combined labels begin with `You` (for example,
`You + Speaker 1`) so user styling and identity normalization remain stable.
These hints are trusted only when that diarization run actually used both
retained source tracks; legacy mixed recordings must still rely on clustering
and voiceprint evidence.

“Keep live transcript”, X, and Escape resolve the choice without either pass.
After ASR commits, a failed or cancelled speaker pass can be retried by itself.
Register for native snapshots before the first read and ignore older revisions.
Controls target the job ID; requests to pause or cancel take effect at worker
checkpoints. Model fallback stays within the configured local provider. A
failed view refresh can be retried without rerunning a committed pass.

Auto Summary requires the initial summary lookup, an idle matching meeting,
no live recording, a resolved choice, and a successful view refresh through the
newest commit. It fetches current rows directly from SQLite. With Auto Summary
disabled, post-call processing still completes and the empty summary remains
available for manual generation. Preserve `source=recording` through recording
handoff and post-call queue links.

Post-call summary start uses two levels of ownership: a module-level in-flight
promise deduplicates React remounts/StrictMode while setup is running, and
`post-call-summary-started:<meeting>` is persisted only after
`api_process_transcript` returns a valid process ID. Preflight, model, transcript
fetch, or invoke failures clear the provisional claim so retry remains possible.
Do not mark summary start before backend acceptance.

If retained audio is unavailable, the job fails with the previous transcript
intact. **Keep live transcript** lets the user finish the handoff using the
saved rows.

Claude summary output uses the optional `summaryMaxTokens` setting and a shared
Rust/UI catalog in `src/lib/claude-output-limits.json`. The application default
is 8,192 tokens (4,096 for original Claude 3), not the model's maximum. Explicit
values must be positive integers within the catalog/application limit. Resolve
the effective default before cache fingerprinting; do not let this setting leak
into Custom Server or other providers. Claude responses must report a completed
stop reason; `max_tokens`, refusal, or missing completion must fail before an
incomplete summary is persisted or cached.

Summary prompts serialize every persisted transcript row with timestamp,
speaker label, and text. This is required for a regeneration after speaker
rename to actually expose the renamed identities to the model. Generated
meeting titles are written through `api_save_meeting_title` before meeting and
sidebar refetches; a local-only title is otherwise immediately replaced by the
stale database value. Meeting export owns content selection first (transcript,
summary, or both) and format selection second. It always fetches all transcript
rows from SQLite, and summary export must support markdown, BlockNote
`summary_json`, and legacy section representations.

File export is native-owned after format selection. `exportSummary.ts` creates
PDF/DOCX/text bytes, opens `@tauri-apps/plugin-dialog` Save, then writes only the
user-selected path through `@tauri-apps/plugin-fs`; cancellation is silent.
Clipboard export remains immediate. Do not restore browser Blob/anchor downloads,
which bypass the requested destination and behave inconsistently in a webview.

---

## 6. Model sources

No dependency on any third party's hosting:

| Model | Source |
|---|---|
| Whisper | HuggingFace (`ggerganov/whisper.cpp`) |
| Parakeet v2 | HuggingFace (`istupakov/…-v2-onnx`) |
| Parakeet v3 | This project's own GitHub release |
| Qwen / Gemma | HuggingFace (`unsloth`, `bartowski`) |
| Diarization | Bundled in the app (`resources/diarization/`) |

### Claude Code CLI provider

The `claude-cli` summary provider is the one provider that is neither an HTTP
call nor a bundled model: it runs the user's own `claude` executable once per
completion (`--print --output-format json`, prompt on stdin). `claude_cli/`
owns discovery, the free `--version` / `auth status --json` probe, and the
one-shot spawn; `llm_client::generate_summary` returns to it early, exactly as
it does for `BuiltInAI`. The CLI is never bundled and no API key is stored —
authentication belongs to the signed-in CLI, which is the point of the provider.

Each run is stripped to a plain model call (`--tools ""`, `--strict-mcp-config`,
`--setting-sources ""`, `--no-session-persistence`) inside an empty app-owned
working directory. Do not relax this: with settings, hooks or MCP servers
loaded, a summary can hit a permission prompt and hang, or absorb an unrelated
project's `CLAUDE.md`. The prompt must stay on stdin — transcripts routinely
exceed the Windows ~32k command-line limit.

Parakeet v3 originally pointed at the upstream project's server; it was mirrored
so this fork doesn't consume someone else's bandwidth.

---

## 7. Building

`frontend/build-cuda-env.bat` sets up MSVC + LLVM + the reassembled CUDA toolkit
and has four modes:

| Mode | Purpose |
|---|---|
| `check` | Type-check only, no link — **safe while the app is running** |
| `lib` | Full build + stage bundled resources next to the exe |
| `test <name>` | Run a Rust test with output shown |
| `bundle` | Packaged installer |

Gotchas:

- A plain `cargo build` does **not** stage bundled resources the way Tauri's
  packaging does, so `lib` copies `resources/diarization` and `templates` next
  to the exe manually. Without this, `resource_dir()` finds nothing.
- The frontend is embedded at compile time. After changing frontend code you
  must rebuild the frontend *and* relink the exe.
- The exe cannot be relinked while it is running (LNK1104). Kill it first.
- Build with `--features cuda,custom-protocol`. Without `custom-protocol` the
  binary tries to load a dev server on localhost instead of the embedded UI.

---

## 8. Windows installer, onboarding, and updates

Packaging verification must include `binaries/onnxruntime/onnxruntime.dll`,
`onnxruntime_providers_shared.dll`, and `onnxruntime-LICENSE.txt` and compare them
with the verified build stage. Do not publish an executable-only update when
introducing this runtime resource; use a newly built installer/updater package.

There are deliberately **two Windows installer executables** in each release.
They contain the same application, but they have different callers and must not
be substituted for one another:

| Release asset | Caller | Purpose |
|---|---|---|
| `*-universal-setup.exe` | A person downloading from GitHub | Native frameless Win32 bootstrapper with the branded first-install UI |
| `*-universal-updater.exe` + `.sig` | Tauri's updater plugin | Unmodified NSIS engine and the Tauri signature over those exact bytes |

`latest.json` always points at `*-universal-updater.exe`, never the bootstrapper.
The updater plugin expects an NSIS-compatible executable and verifies the exact
download against the adjacent signature. Embedding the NSIS engine in the
bootstrapper does not transfer that signature to the outer executable.

### Manual setup path

```text
build-universal-windows.ps1
  -> Tauri builds the universal NSIS engine
  -> build-installer-bootstrapper.ps1 embeds that engine as RCDATA
  -> user runs the frameless bootstrapper
  -> bootstrapper extracts + SHA-256 verifies the engine in %TEMP%
  -> engine runs in passive mode with its stock window forced hidden
  -> bootstrapper shows completion and launches meetily.exe
```

Relevant files:

| File | Responsibility |
|---|---|
| `frontend/src-tauri/installer-bootstrapper/bootstrapper.cpp` | Frameless `WS_POPUP` shell, custom close/minimize controls, folder selection, extraction, hash verification, process supervision, completion UI |
| `frontend/scripts/build-installer-bootstrapper.ps1` | Compiles the bootstrapper with MSVC `/MT`, embeds the finalized NSIS payload and its generated SHA-256 |
| `frontend/src-tauri/windows/installer.nsi` | Tauri NSIS template used as the actual install/update engine |
| `frontend/src-tauri/windows/installer-hooks.nsh` | Hardware backend detection, dependency checks, runtime staging, and selected-backend persistence |
| `frontend/scripts/build-universal-windows.ps1` | Builds CPU/Vulkan/CUDA variants, packages NSIS, builds the outer setup, signs updater bytes, and writes `latest.json`/checksums |

The bootstrapper shows byte-accurate determinate progress while extracting its
payload. During installation it launches NSIS with `/P` rather than `/S`, hides
the stock window before display, and reads its real progress control/current
operation text. It combines that with explicit phase-completion milestones
under the temporary
`HKCU\Software\meetily\InstallerProgress\<token>` key. This gives a real percent
while still identifying runtime phases where NSIS itself is waiting on a child
installer. For bundled files, `build-installer-bootstrapper.ps1` embeds the
ordered uncompressed file sizes; the wrapper combines NSIS's current-file
percentage with those sizes so large CUDA/runtime files advance smoothly rather
than jumping once per `File` command. Text uses GDI+ grayscale grid-fitted
antialiasing rather than GDI `DrawText`, and the
completion badge alone is supersampled before being composited into the normal
window buffer. Whole-window supersampling is unsafe because several GDI APIs
ignore world transforms and produce a quarter-size UI. Progress from NSIS,
milestones, and byte weighting is clamped monotonically because sources can
briefly report an older value during phase transitions. The key is unique per run and removed when
the engine exits. Closing
is blocked once installation starts because externally terminating NSIS can
leave a partial installation. The wrapper also restores the previously
registered install path from `HKCU\Software\meetily\Meetily - Actually Free`
before offering the default. Fresh installs default to
`%LOCALAPPDATA%\Meetily-ActuallyFree` (no spaces); do not derive the folder from
the display product name, which intentionally contains spaces.

Backend selection still belongs to `installer-hooks.nsh`; do not reimplement it
in the bootstrapper. The universal package stages three app executables and the
hook chooses CUDA, Vulkan, or CPU, then installs the chosen variant as the
canonical `meetily.exe`. In-app updates continue through the raw NSIS engine so
they retain Tauri's `/P /R /UPDATE /ARGS` behavior.

CUDA selection also distinguishes missing or outdated NVIDIA drivers from a PC
with no NVIDIA display adapter. The hook checks PCI display-class metadata so a
fresh Windows install using Microsoft Basic Display Adapter is still recognized,
then reports the CUDA fallback reason through the run-specific progress registry
key. The frameless setup shows that notice on its completion page, including the
minimum NVIDIA driver and the temporary Vulkan/CPU selection. Keep this decision
in NSIS; the bootstrapper only presents the result and removes the temporary key.

The selected Whisper backend is compiled into the installed executable; closing
and reopening a Vulkan build cannot turn it into the CUDA build. Setup Overview
and completed-onboarding startup therefore run a fresh, timeout-bounded
`nvidia-smi` check.
Before a compatible driver exists it links to NVIDIA's driver page. If CUDA
becomes available later, it replaces the stale "Vulkan selected" message with a
prompt to rerun the latest setup, which safely installs the CUDA executable.
That action links directly to the current version's `*-universal-setup.exe`, not
the updater engine listed beside it on the release.

Vulkan selection requires the 64-bit system loader and runs the staged x64
`meetily-vulkan-probe.exe`, which applies GGML's device-selection policy and
requires every selected device to provide Vulkan 1.2, a compute queue, 16-bit
storage support, and successful logical-device creation. This follows modern
Intel/AMD DCH discovery without a fragile registry scan. Do not
replace it with a loader-file-only check: stale loaders can exist without a
usable ICD, and the Vulkan backend cannot safely assume CPU fallback. A legacy
Khronos ICD scan remains only for packages missing the probe. The helper is
installer-only and is removed with the staged variants after selection.

The raw engine detects `/UPDATE` before its install-files page is shown. Update
mode must use updater-specific chrome and language (`Meetily - Actually Free
Updater`, `Updating Meetily`, and `Updating app files`) rather than exposing the
setup wording. Keep the verbose NSIS extraction log collapsed, preserve the
stock MUI header font metrics so title/subtitle rectangles do not overlap at
scaled DPI, and show a monotonic overall percentage in the header. The update
progress color matches the blue native bootstrapper; setup-only pages and all
hardware/runtime decisions remain shared with the normal installer.
`nsis-progress/MeetilyProgress.cpp` subclasses NSIS's current-operation label on
the UI thread, preserves its per-file text, and maps that file percentage through
the build-generated uncompressed-size table to drive a separate overall bar and
header percentage. Build it before every Tauri NSIS bundle; the install thread is
blocked inside large `File` opcodes, so script timers cannot provide this signal.
Every install/update rewrites uninstall-key `DisplayVersion`, then broadcasts a
shell/settings change notification. Without that notification, an Installed
Apps window left open during an update can continue showing the previous
version even though the registry and executable already contain the new one.

### Update-consent path

Update consent is an application preference, not an installer option:

```text
WelcomeStep.tsx
  -> invoke("set_check_updates_on_launch")
  -> src-tauri/src/lib.rs writes data/check-updates-on-launch.txt
  -> UpdateCheckProvider.tsx reads get_check_updates_on_launch on app startup
  -> updateService.ts / Tauri updater checks latest.json when enabled
```

The first app process has already started before the user answers onboarding,
so the preference takes effect on the next launch. A manual check remains
available from About. Setup must not write this preference or add the question
back to NSIS.

Onboarding itself is rendered by
`frontend/src/components/onboarding/OnboardingFlow.tsx`. The update choice is in
`steps/WelcomeStep.tsx`; the fork issue link is in `steps/SetupOverviewStep.tsx`
and uses the `open_external_url` Tauri command because browser-style
`target="_blank"` links are unreliable inside a desktop webview. On Windows that
command calls `ShellExecuteW` directly; do not regress it to `cmd /C start`,
which flashes a console and mishandles some URLs.

The main window has `center: true` in `tauri.conf.json` so first-run onboarding
opens on the center of the active display instead of inheriting Windows' default
top-left placement.

Model downloads are sequential: the required Parakeet transcription model owns
the connection until it reaches 100%, then the selected summary model starts.
The download step labels these as Step 1 and Step 2 and renders only the active
step's progress bar. After the user continues, active transfers appear as a
compact top-right indicator that expands on hover or keyboard focus; it must not
reserve space or shift later onboarding pages. Completion and errors use short
bottom-right Sonner notifications.

Built-in summary models use exact published byte sizes. Smaller files are
`Incomplete`, retained, and resumed with a validated HTTP `Content-Range`; only
an exact-size file with valid GGUF magic becomes `Available`. Progress reaching
100 is not completion until validation succeeds and Rust emits `completed`.

### Release rules

The updater is already "inside the app" from the user's perspective: the Tauri
plugin checks `latest.json`, downloads `*-universal-updater.exe`, verifies its
matching `.sig`, exits Meetily, and launches that payload to replace files that
the running process cannot overwrite. GitHub must expose the updater as a
release asset so installed clients can download it. Users manually launch only
`*-universal-setup.exe`; removing the updater asset breaks in-app updates.

- Tauri updater signing and Windows Authenticode are separate. This fork's
  updater signature is required. Published builds are currently unsigned and
  must pass the explicit `-AllowUnsigned` build switch; Authenticode support
  remains available when `DIGICERT_KEYPAIR_ALIAS` is configured.
- Never modify `*-universal-updater.exe` after Tauri generates its `.sig`.
- When PDBs are generated, the universal builder preserves each EXE/PDB pair in
  `target/release-symbols/<version>/<backend>` before packaging. Tauri may relink
  the CPU placeholder; retain and verify the pre-packaging symbols against the
  actual staged backend executable, not that later placeholder.
- The outer `setup.exe` has no Tauri `.sig`; `SHA256SUMS.txt` covers it for
  manual verification.
- Keep the updater private key and password under the ignored
  `.build-tools/updater/` directory. Losing them prevents compatible updates.
- `-PackageOnly` reuses staged CPU/Vulkan/CUDA binaries but still rebuilds NSIS,
  the bootstrapper, updater metadata, and checksums. Use it only for installer
  shell/template changes. Frontend, Rust, icon, or Tauri-command changes require
  a full universal build: the post-install hook replaces the freshly packaged
  placeholder with one of those staged variants, so stale variants silently
  install stale application code.
- `-BootstrapperOnly` is narrower: it re-embeds the existing universal updater
  engine, rebuilds only the native outer setup, and refreshes checksums. Use it
  only for `installer-bootstrapper/bootstrapper.cpp` presentation changes; it
  deliberately does not regenerate NSIS, application variants, or `latest.json`.
  It refuses to run unless the existing metadata version, URL, and signature
  match the updater engine.
- `tauri.updater.conf.json` deliberately clears `beforeBuildCommand`. The
  universal script builds Next.js once unless `-SkipFrontend` is passed; letting
  Tauri build it again changes the embedded assets and forces a redundant second
  CPU relink. The script also creates `universal.marker` before compiling any
  variants so that adding the resource later cannot invalidate the first CPU
  build. Do not restore the command in that overlay or move marker creation back
  below variant compilation.
- `setup.exe --verify-payload` extracts and verifies the embedded engine without
  installing it; use this as a release smoke test.
- `node frontend/scripts/verify-windows-release.mjs [asset-directory]` verifies
  manifest routing, checksums, both Minisign signatures, NSIS archive integrity,
  packaged variant hashes, and the bootstrapper payload without installation.
- Isolated worktrees can pass `-LlvmDir`, `-VulkanSdk`, and `-CudaToolkit` to the
  universal builder to reuse installed toolchains without writing into another
  checkout. Runtime staging must use that same CUDA toolkit.

Native updater downloads in `app_update.rs` are owned by a frontend-generated
request ID. Cancellation, completion cleanup, and installation must remain scoped
to that ID; an old dialog must not discard another dialog's download. Rust reserves
verified bytes until installation or cancellation and rejects replacement during
installation. The dialog enters its non-cancellable phase after the download
command resolves, not upon receipt of the progress channel's Finished event.

### Branding assets

`frontend/src-tauri/icon-source.png` is the canonical high-resolution logo.
Tauri's icon generator produces the platform family under `src-tauri/icons/`.
Those generated files feed every native surface through these connections:

```text
icon-source.png
  -> icons/icon.ico  -> Windows app/taskbar + NSIS + bootstrapper executable
  -> icons/icon.png  -> native Windows notifications
  -> default app icon -> system tray (tray.rs)
  -> icons/icon.icns -> macOS bundle
  -> public/logo-collapsed.png + public/icon_*.png -> in-app/web assets
  -> src/app/favicon.ico -> Next.js favicon
```

`tauri.conf.json` and `build-installer-bootstrapper.ps1` both reference the
generated `icon.*` family. Do not introduce a second `app_icon.*` family: that
previous duplication allowed the tray/app and installer to silently use
different brands. The README intentionally renders `icon-source.png` from the
repository so GitHub uses the same canonical art.

On Windows, `com.meetily.ai` is also the single shell identity: it is Tauri's
bundle identifier, the installer shortcut AUMID, and the explicit process AUMID
set before any windows are created. Setup and updater runs recreate Start Menu
shortcuts (and any existing desktop shortcut) with `meetily.exe,0` as the
explicit icon source, then call `SHChangeNotify`; application startup must not
replace those installer-owned shortcuts with PNG-backed WScript shortcuts.

---

## 9. macOS Apple Silicon capture and releases

The supported macOS target is Apple Silicon on macOS 14.2 Sonoma or later. The
minimum is not merely a product choice: the native Core Audio process-tap path
depends on APIs introduced in 14.2. Keep these declarations aligned:

| Declaration | Responsibility |
|---|---|
| `frontend/src-tauri/.cargo/config.toml` | Rust linker deployment target |
| `frontend/src-tauri/tauri.macos.conf.json` | Tauri bundle minimum system version |
| `.github/workflows/build-macos.yml` | CI `MACOSX_DEPLOYMENT_TARGET` |
| `README.md` | User-visible support statement |

### Native capture and permission model

Responsibility map:

| File | macOS responsibility |
|---|---|
| `audio/capture/core_audio.rs` | Create the global process tap, aggregate device, stream, and audible probe |
| `audio/permissions.rs` | Preserve legacy IPC names while routing verification to the Core Audio probe |
| `audio/capture/backend_config.rs` | Expose only implemented backends for the current platform |
| `components/onboarding/steps/AudioTestStep.tsx` | Serialize the native singleton monitor and guide audible testing |
| `hooks/usePermissionCheck.ts` | Session-scoped verification state and deduplicated manual Recheck |
| `audio/recording_preferences.rs` | Custom-root safety and backend metadata returned to the UI |
| `.github/workflows/build-macos.yml` | Build and verify a candidate without publishing |
| `.github/workflows/publish-macos.yml` | Promote one exact successful candidate artifact |
| `.github/workflows/smoke-test-macos-release.yml` | Download and verify the exact public DMG |

macOS uses one implemented system-audio backend: the Core Audio global process
tap in `audio/capture/core_audio.rs`. `AudioCaptureBackend::available_backends()`
therefore exposes only Core Audio on macOS. The `ScreenCaptureKit` enum variant
still exists for cross-platform compatibility and old settings, but it must not
be offered as a selectable macOS backend.

The global tap follows the current default output route. A listed output-device
name proves that an output exists; it does not prove Audio Capture authorization,
and a non-default output name cannot retarget the global tap. The macOS UI keeps
this route read-only and directs users to Sound settings. Do not restore a
selectable output list unless capture actually binds to that route.

Creating the process tap triggers the OS Audio Capture prompt. A successful tap
creation is still not enough because a denied tap can produce an all-zero stream.
`trigger_system_audio_permission_command` starts the real tap for up to five
seconds and returns early only after receiving an audible sample. UI text must
ask the user to play audio during that interval. The result is stored in
`sessionStorage`, not durable app storage: authorization can be revoked between
launches, so each new app session must not trust an old success forever.

`AudioTestStep` serializes transitions because `start_audio_level_monitoring`
controls one process-global native monitor. Retests, device changes, React
StrictMode cleanup, and unmount can overlap asynchronous permission calls. Keep
the generation checks after every await and keep the transition chain; a stale
probe must not start or stop the next probe's monitor.

Core Audio can change sample rate when the default route changes. The live
resampler is configured at stream creation and cannot safely absorb that change,
so the stream reports a fatal error and uses the command-owned stop/final-save
path. Unexpected stream completion does the same. Never reduce either condition
to a log line while the global recording flag remains true.

Recording destination initialization is also part of startup, not a best-effort
background operation. The custom root is created and write-probed before it is
persisted; `RecordingSaver` creates its meeting folder/checkpoint savers before
returning a chunk sender. Otherwise the channel accepts and silently discards
all audio while the UI appears to record.

The two required privacy strings are `NSMicrophoneUsageDescription` and
`NSAudioCaptureUsageDescription` in `Info.plist`. The shipped entitlement file
contains only the audio-input entitlement currently needed by this build. Do not
add speculative screen-capture, audio-output, or temporary-exception keys; CI
parses both files and verifies the packaged values.

### Bundle integrity and writable data

A signed `.app` is immutable at runtime. Writing a database, settings, models,
or logs beneath `Meetily.app/Contents/MacOS` changes the sealed bundle and makes
`codesign --verify --deep --strict` fail after first launch. macOS therefore
uses `~/Library/Application Support/Meetily` for core data,
`~/Library/Application Support/com.meetily.ai` for Tauri plugin stores, and
`~/Movies/meetily-recordings` (or the configured root) for recordings. Bundled
diarization models and sidecars are read-only resources.

The build and published-release smoke tests deliberately launch the installed
app twice and verify its signature after runtime writes. The first launch covers
fresh database/onboarding initialization; the second covers reopening existing
state. Keep both launches and the post-launch signature checks. A build-only
signature check cannot detect this class of regression.

### Release topology

Windows and macOS do not share a production-release workflow:

- Windows `vX.Y.Z` remains GitHub Latest and owns `latest.json`, the universal
  setup executable, and the updater engine/signature.
- macOS `vX.Y.Z-macos` is a separate immutable, non-latest release containing
  the Apple Silicon DMG, checksum, and release provenance metadata. There is no
  compatible macOS updater artifact or macOS entry in `latest.json`.
- `UpdateCheckProvider`, tray actions, onboarding update consent, and About must
  not invoke Tauri's updater on macOS. About links to the GitHub releases page
  instead.
- `.github/workflows/build-macos.yml` is the only production Apple Silicon build
  workflow. It never publishes. The removed generic `release.yml` must not be
  recreated because it bypassed the platform-specific release invariants.
- `build-macos.yml` compiles macOS-only Rust, executes both sidecars, validates
  architecture/metadata/resources, installs the app, launches it twice, and
  uploads the DMG, checksum, and build-identity metadata as one candidate.
- `.github/workflows/publish-macos.yml` accepts a successful candidate run ID,
  requires physical macOS 14.2 signoff and verifies the immutable-release
  setting with a protected read-only Administration token before reserving the
  tag. It validates the canonical workflow ID, current `main` commit, sole
  artifact archive digest, run attempt, checksum, physical-test DMG digest,
  public API digests, immutable status, and Latest isolation, then promotes those
  exact bytes. It must not rebuild from mutable `main`.
- After publishing, run `smoke-test-macos-release.yml` against the exact public
  tag. This independently downloads and launches what users receive.

Unsigned CI builds are ad-hoc signed and are not notarized. First launch may
require Control-click and Open. Notarization is enabled only when all Apple
certificate/account secrets are configured and `sign-and-notarize=true`; never
claim notarization based on ad-hoc `codesign` success.

CI runs on an explicit Apple Silicon macOS 15 image while retaining and checking
the 14.2 deployment target. The runner has no meaningful microphone, speaker
route, Bluetooth device, or
interactive privacy UI. Native CI proves build, package, sidecar, startup,
storage, and signature invariants, but a physical Apple Silicon Mac must still
test on macOS 14.2: microphone input, audible system capture, permission
denial/retry, output-route changes, pause/resume/stop, and the three retained MP4
tracks. The publisher's attestation inputs make this a release gate.

The operational commands, immutable rollback procedure, CI assertions, and
physical-device checklist are in `.github/workflows/MACOS_RELEASE.md`.
