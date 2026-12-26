# Cohere Transcribe 2 — local Post-Call/Retranscription

## Scope

Cohere Transcribe 2 is available only as a **local Post-Call/Retranscription** engine. It is not available for live capture, live transcription readiness, audio import, or cloud transcription. There is no Cohere cloud SDK, API key, or audio upload. Model weights are downloaded once into the app-data model root; inference is offline after installation.

The provider identifier is `cohere-local`. Catalog model IDs are `cohere-transcribe-2.0` and `cohere-transcribe-2.0-nano`.

## Architecture

Meetily does not link `transcribe.cpp` or ggml into the main application. A separate binary-only `cohere-helper` crate owns `transcribe-cpp` 0.6.0 and one resident model. This isolation is required because `whisper-rs` and `transcribe.cpp` both embed ggml and cannot be linked into the same application binary.

The helper supports Metal, CUDA, and Vulkan through its feature set. It uses `Backend::Auto`, so CPU is used only when no usable GPU in the compiled backend set initializes. The actual backend is returned in load/status responses. A later model-load, OOM, or inference failure is not hidden by a CPU retry. ROCm and other unsupported GPU families are outside this backend set.

The helper keeps stdout reserved for versioned JSON lines. Native diagnostics go to stderr. Requests have a protocol version and request ID, and only one request is outstanding at a time. Load responses include architecture, variant, and actual backend. Transcription responses contain text and transient word rows relative to the input PCM segment. Errors do not include partial transcripts.

On Windows, `HelperClient::start()` passes `CREATE_NO_WINDOW` (`0x08000000`) when spawning the helper so its console-subsystem binary does not create a visible console. This changes process creation only; the JSON protocol and local-only data flow are unchanged.

The parent writes a unique private little-endian f32, 16 kHz mono PCM file, closes it before sending the request, and retains it until the matching response or helper reap. The helper only reads that file. Cancellation kills and waits for the helper before temporary files are removed. A late response cannot be published after cancellation.

## Model artifacts

The catalog uses commit-pinned Hugging Face URLs and exact sizes and SHA-256 values:

- 2B Q8_0: 2,352,361,856 bytes, `5541edf296d1c2eac72aa299d653ad750dc1161c8986e1a3df560c3f1507d9ca`.
- Nano Q8_0: 527,797,280 bytes, `2afb16bce03e75f2c25aefc3dbc0eaba8734a98a6ddb3bba50147d6b6fcbcd89`.

The helper verifies size and SHA-256 before model loading, so a multi-GB hash read happens inside the cancellable helper process rather than in the UI or batch future. Downloads also verify the streamed bytes before atomic rename. Model weights are never committed or bundled in the signed application.

Apache-2.0 terms, Cohere/Cohere Labs attribution, transcribe.cpp's MIT notice, and third-party notices are in `frontend/src-tauri/resources/cohere/`.

## Batch and provenance contract

- `audio/batch.rs` captures a `BatchModelRef` at admission. Resume does not re-read and potentially switch the selected artifact.
- The existing batch lease owns the helper process. Loading, active inference, and unloading are distinct busy states. A failed unload retains the resident and lease; drop/panic cleanup attempts to stop and reap the helper before releasing it.
- Pause, live preemption, cancellation, load failure, inference failure, and application exit use the same stop/reap path. No lease is released while native work may still be active.
- Existing VAD turn bounds, stable ordering, `capture_source`, and publication transactions are unchanged. Word rows are transient and are not written to SQLite or `TranscriptSegment` in this lane.
- The parent adds the segment start exactly once when validating transient word intervals. It never infers `capture_source` or speaker identity from Cohere output.
- Cohere does not provide speaker diarization, custom vocabulary, translation, or native streaming. Saved text uses verbatim mode. Unsupported languages and vocabulary are rejected before preference writes. Partial, aborted, truncated, or repeated output is discarded.
- Live and import provider selection reject `cohere-local`; `speakers_only` remains ASR-free.

## Interfaces

Native model commands are registered in `frontend/src-tauri/src/lib.rs`:

- `cohere_get_available_models`
- `cohere_get_models_directory`
- `cohere_download_model`
- `cohere_load_model`
- `cohere_validate_model_ready`
- `cohere_unload_model`
- `cohere_is_model_loaded`
- `cohere_get_current_model`

Post-call settings use the existing `postCallProvider` and `postCallModel` columns. Live settings do not accept the provider. The frontend model manager supports local install, activation, selection, and removal through `cohere_download_model` and `uninstall_optional_model`.

The helper is packaged as a platform-specific Tauri `externalBin`. Windows universal builds stage CPU, Vulkan, and CUDA helper variants and the installer selects the matching helper with the app variant. The main application must not depend on `transcribe-cpp`.

## Verification

Focused native checks:

```bash
cd frontend/src-tauri
cargo test -p meetily --lib -- optional_models
cargo test -p meetily --lib -- audio::retranscription::tests
cargo test -p meetily --lib -- model_switch_releases_
cargo test -p cohere-helper
```

Frontend checks are sequential:

```bash
cd frontend
pnpm dlx bun@1.3.10 scripts/test-isolated.mjs
pnpm run build
pnpm exec tsc --noEmit
```

The opt-in real-model test is `cohere_engine::tests::real_helper_inference`. It requires `MEETILY_COHERE_MODEL_DIR`, `MEETILY_COHERE_HELPER`, and `MEETILY_COHERE_PCM` (little-endian f32), and is run with:

```bash
cargo test -p meetily --lib real_helper_inference -- --ignored --nocapture --test-threads=1
```

Real-model tests are ignored by default. Report the fixture type and what they establish; ordinary unit tests do not establish speech accuracy or hardware performance.

macOS package gate:

```bash
cd frontend
pnpm exec tauri build --target aarch64-apple-darwin --bundles dmg
```

Windows universal package gate on Windows:

```powershell
powershell -File frontend/scripts/build-universal-windows.ps1
node frontend/scripts/verify-windows-release.mjs
```

A Rust/frontend change requires the full universal Windows build, not `-PackageOnly`.

## Verification results (2026-12-22)

- Native checks passed: 4 optional-model tests, 27 retranscription tests, 2 model-switch tests, and 2 helper tests. The opt-in real helper-client inference test also passed on Metal with 22 word rows.
- TypeScript checking and the Next production build passed. The isolated frontend run passed 89/91 files; `tests/post-call-jobs.test.tsx` passed all 19 tests. The two remaining i18n date-format failures were reproduced on an unchanged `HEAD` archive and are baseline issues, not regressions from this change.
- The ARM64 DMG was built and verified at `frontend/dist/Meetily-ActuallyFree-0.2.26-arm64.dmg` (SHA-256 `9cc92ef6aaa344d5045963fada38e79b452a31e87765e1c2aed93c1121442e1c`). The packaged app passed codesign verification and `--audio-capture-status` launch. The packaged Cohere helper also completed load, transcription, word timestamps, and shutdown on Metal.
- Windows helper variant build/install/verifier changes are present but have not been built or qualified on Windows.

## Remaining limits

- Word timestamps are transient in this lane; durable word rows and word-based speaker re-splitting are separate designs.
- Cohere does not replace the existing Pyannote/WeSpeaker/Nemotron attribution stage.
- Real-meeting accuracy, 2B memory use, physical GPU behavior, installed-app offline inference, and Windows CUDA/Vulkan behavior still require qualification.
- Windows helper console suppression requires validation on a Windows host; it has not been runtime-tested in this macOS worktree.
- Default local macOS builds are ad-hoc signed. Notarization and publication require separate credentials and approval. A local build is not a GitHub release.
