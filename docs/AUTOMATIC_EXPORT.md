# Automatic meeting export (#72)

Settings → General → **Automatic export** starts off. Choose a folder, check
the format and filename example, then select **Turn on automatic export**.
Browsing, cancelling or leaving an unsaved draft does not enable it. The files
are unencrypted and include speaker names. Use a trusted folder and account
for any sharing or synchronization.

Each new recording or audio import gets one document containing the saved
transcript and, when available, the visible AI summary. A summary can arrive
later. The document omits empty sections, personal notes, separate action
items, backup summaries, cached translations, audio and recording paths.
Automatic export never starts transcription or summary generation.

There is no initial export of existing meetings. Renaming a meeting, editing
its transcript text, replacing its turns, saving a summary or successfully
regenerating one includes that meeting. Speaker-only changes, recording-time
repairs and automatic action extraction update already participating meetings.
This prevents library maintenance and contact merges from exporting untouched
history.

## Destination and recovery

- Formats are Markdown, PDF, Word (.docx), text and JSON. The filename pattern
  accepts `{date}` (`YYYY-MM-DD`), `{time}` (`HH-MM-SS`) and `{title}` once each,
  in any order. All are optional. Surround them with letters, numbers, spaces,
  `-`, `_`, parentheses or square brackets. Use at most 96 UTF-8 bytes. Dates
  use local meeting start time. Meetily sanitizes and shortens the title,
  appends a short ID derived from the meeting ID, and supplies the extension.
- The first successful name is stable per meeting, directory and format.
  Retitles and pattern changes keep existing filenames. Changing the format
  creates a separate document on the next applicable save. A folder change
  applies to outstanding work and future saves; completed files stay put.
- A failure toast links to General. It shows counts, the first affected
  meeting or filename and recovery advice. Move an edited copy aside, reconnect
  the original drive, close the file in an editor, or pick another format as
  appropriate. **Retry exports** requeues outstanding work. Failed jobs also
  retry on a new qualifying save or a settings change. Reloading alone does
  not repeatedly retry a failure.
- **Turn off** cancels the queue and revokes the folder approval. Selecting a
  folder again is required to re-enable it. Deleting a meeting removes its job
  and file receipts. Neither operation deletes external files.

## Ownership and integration

1. `AutoExportSettings.tsx` uses `api_get_auto_export`,
   `api_select_auto_export_folder`, `api_save_auto_export` and
   `api_retry_auto_exports`. Only the main window can call the six commands in
   `auto_export/commands.rs`. The native picker returns a one-use selection ID
   and display path. Saving checks the settings version and write access.
   SQLite stores an opaque grant ID. The canonical directory and filesystem
   identity live in `auto-export-<uuid>.json` under the install data root.
   Legacy `.db` import stages the copy and clears grants, jobs and receipts
   before making it the active library. A failed reset leaves the source alone.
2. `20261219173000_auto_export.sql` updates `auto_export_jobs` in the **same
   transaction** as a source edit. Rollback discards both. Each participating
   meeting has one row; newer changes invalidate an in-flight ticket and move
   that meeting behind other waiting jobs. The `saved` state tracks
   participation. No content is copied into the queue.
   `DatabaseManager` installs SQLx update/rollback/commit hooks on each managed
   connection. They only mark changes and wake a listener. A coalesced
   `auto-export-changed` event carries no meeting data. Shutdown closes the
   pool and ends the listener. Preserve these hooks if adding other listeners.
3. Stop (`TranscriptsRepository::save_transcript`) and audio import
   (`create_meeting_with_transcripts`) commit the meeting and turns together.
   For #80, `audio/retranscription/persistence.rs::replace` is the integration
   point: deleting and inserting `transcripts` on the managed pool already
   fires the triggers. A rollback leaves the previous document alone. Keep
   JSON and metadata mirrors in `retranscription.rs::run` outside this path.
   For #69, a committed `UPDATE transcripts SET speaker = …` refreshes the
   participating meeting. The exporter reads stored labels, including overlaps,
   without inferring identities. If attribution moves the visible label to a
   new column or table, adapt both the trigger and `queue.rs` turn query.
   For a new persistence path that bypasses the watched fields, insert into
   `auto_export_changes(meeting_id, enroll)` in the **source transaction**;
   use `0` for derived updates and `1` for an explicit meeting save.
4. `AutoExportWorker.tsx` lives above route changes in the main layout.
   `api_next_auto_export` claims one queued meeting and reads title, duration,
   ordered turns and saved summary in one SQLite snapshot. `saved_export_summary`
   shares the [manual export](MEETING_EXPORT.md) read-only recovery checks.
   `auto-export.worker.ts` uses `savedMeetingMarkdown` and `encodeExport` in
   a separate worker. The date includes the year instead of a relative day.
   `api_finish_auto_export` receives bytes and the ticket, or a failure code.
   The renderer supplies no output path. Pending work survives exit, and a new
   page or idle window focus can reclaim an interrupted render.
5. `auto_export/files.rs` checks the approved directory and leaf name. New
   files use up to 32 collision candidates and no-clobber publication. For an
   update, the existing regular file must match the receipt's SHA-256 digest
   of its filesystem identity and bytes. A blocking worker stages and syncs
   the new file in the destination. `queue::commit_document` rechecks the ticket
   under `BEGIN IMMEDIATE`, records the receipt, publishes by rename and
   commits. A rejected ticket drops the temporary file. An ordinary rename
   failure rolls back the receipt. There is no truncate or delete-first path.

## Limits and verification

- The main WebView must run for rendering to progress. One render runs at a
  time, with a 90-second worker timeout, a 25,000-turn / 8 MiB saved-input
  limit, a 75,000-line guard for Word/PDF and a 32 MiB output limit. Unsupported
  Helvetica/WinAnsi text in PDF and invalid XML characters in Word fail with
  advice to choose a different format. These checks preserve the prior file.
- The filesystem and SQLite cannot share a crash-atomic commit. A hard stop
  can leave a staging file or a published file without its new receipt. The
  next attempt may report a conflict or use a separate collision name.
  Identity changes introduced by sync tools can also cause a conflict. Use a
  trusted local directory: a competing process can still race the final
  metadata check and rename. Slow or unavailable storage can delay native
  filesystem calls; the worker timeout applies to rendering only.
- From `frontend/`, run `bun test tests/lib/auto-export.test.ts` and
  `bun test tests/settings/auto-export.test.tsx` separately. They exercise
  worker output (including Word XML), format failures, wakeup coalescing,
  transport recovery, opt-in, stale drafts, retry and disable. Run
  `bun scripts/test-isolated.mjs` for the existing export and app regressions.
- From the repository root, native filters are `cargo test -p meetily --lib
  auto_export::`, `cargo test -p meetily --lib meeting_export_` and
  `cargo test -p meetily --lib database::manager::tests`. Fixtures use synthetic
  migrated SQLite and temporary directories. They cover opt-in, committed and
  rolled-back saves, summary recovery, label refresh, stale tickets after
  staging, deletion, collisions, external edits, unavailable directories and
  Windows sharing failures. Unix has a separate symlink test.
- Local Windows checks used an isolated offline Rust harness with Tauri
  boundaries stubbed, plus an isolated Webpack worker bundle. Synthetic import,
  label and replacement persistence and a save/edit round trip in all five
  formats ran without audio or models. The integrated build and desktop checks
  still need to exercise the native picker, WebView worker loading, binary IPC,
  reload, tray behavior and filesystem permissions on each supported platform.
