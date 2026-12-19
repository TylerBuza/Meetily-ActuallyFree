# Where imported meetings are saved (#85)

**Settings → General → Meeting Recordings** and **Settings → Recording →
Change folder** both save `preferences.save_folder` in `recording_preferences.json`
via `patchRecordingPreferences`. The General picker is available even with
live **Save audio** off. An explicit import still copies the selected file.

`ImportAudioDialog` and `useImportAudio` send a single source path through
`start_import_audio_command`. Drag-and-drop uses the first supported file.
MP4, MKV and WebM follow the same path as audio files. Import runs as a
batch transcription job for that file; retranscription reuses a saved
meeting's folder.

`audio/import.rs::run_import` reads the destination once on the copy worker.
`recordings_folder_for_import` uses the [checked recording store and
decoder](CAPTURE_STARTUP.md#saved-capture-choices). It reads the current
cached choice without applying live device settings or rewriting preferences.
On macOS, the import lookup rejects a destination inside the running app
bundle. Existing startup and live preference handling are unchanged.

- A missing store or `{}` uses the existing platform default. On Windows
  that is normally `Music\meetily-recordings`. A read or decode error, a
  missing required field, or a blank saved path stops the import.
- `create_meeting_folder` creates a unique child without checkpoints.
  The source stays in place. The copy keeps its extension as `audio.<ext>`.
  Decode, `meetings.folder_path`, `transcripts.json`, and `metadata.json`
  all use that same child. Changing the setting does not move prior meetings.
- A directory or copy error reaches the dialog via `import-error` with the
  target path and OS error. The dialog wraps long paths and preserves spaces.
  No other destination is attempted, and the meeting insert has not run. As
  before, a failed copy can leave a partial folder. Cancellation cleanup
  targets the new meeting only. Live
  [checkpoint recovery](RECORDING_CHECKPOINT_RECOVERY.md) is unchanged.

## Verification

From the repository root, with native prerequisites and the frontend export:

```text
cargo test -p meetily --lib --no-default-features -- import_folder_ capture_preferences_ meeting_folders_never_reuse_an_existing_directory imported_filename_is_automatic_until_edited test_write_import_metadata
```

The five `import_folder_` tests use temporary folders, JSON and byte fixtures.
An isolated Windows harness also ran the production `start_import` and
`run_import` bodies with fake platform paths, Tauri store/events, database
and speech pipeline. On `e103599` a saved custom path still produced a
meeting in fake Music. Placing a file at fake Music blocked the import
(Windows error 183). After the fix the same import succeeded without looking
up Music. All 16 extracted repository tests and 10 harness replays passed,
including Unicode and spaces, a change of folder during import, blocked
creation and copy, failed preference reads, fresh defaults, retry and
cancellation. These checks did not exercise Windows Controlled Folder Access,
the reporter's specific error 2, a running Tauri store, or media decoding.

With mocked IPC, the dialog and hook forwarded the selected source, manual
title, language and model for both picker and preselected inputs. A Chrome
fixture rendered the error state with the project's Tailwind CSS and mocked
Radix primitives. A long synthetic Windows path previously pushed **Close**
and **Try Again** outside the panel. Both controls now fit with zero horizontal
overflow at 504 and 832 px viewport widths. The installed WebView was not run.
