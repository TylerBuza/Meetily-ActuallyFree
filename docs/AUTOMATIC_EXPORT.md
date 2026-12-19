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
- **Turn off** revokes approval and cancels queued work, including a proposed
  folder change that is still checking write access. Selecting a folder again
  is required to re-enable it. Deleting a meeting removes its job and receipts.
  An already issued filesystem write can still finish in the original folder.
  Neither operation deletes external files.

## Ownership and integration

1. `AutoExportSettings.tsx` uses `api_get_auto_export`,
   `api_select_auto_export_folder`, `api_save_auto_export` and
   `api_retry_auto_exports`. Only the main window can call the six commands in
   `auto_export/commands.rs`. The native picker returns a one-use selection ID
   and display path. Saving checks the settings version and write access.
   SQLite stores an opaque grant ID. The canonical directory and filesystem
   identity live in `auto-export-<uuid>.json` under the install data root.
   Legacy `.db` import stages the copy and clears grants, jobs and receipts.
   It checks the WAL checkpoint and explicitly closes the single migration
   connection before renaming the database, including on Windows. A failed
   reset leaves the source alone and no new active library.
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
   On the `e103599` base, `audio/retranscription.rs::run_retranscription` commits
   the `transcripts` delete/insert before writing JSON and metadata mirrors.
   When integrating #80, the same transaction in
   `audio/retranscription/persistence.rs::replace` on the managed pool already
   fires the triggers. A rollback leaves the previous document alone. Keep
   mirror writes in `retranscription.rs::run` outside this path.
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
5. The blocking worker in `auto_export/queue.rs` owns an export-only mutex
   through acknowledgement, even when its caller goes away. A replacement
   WebView waits on the same mutex **before** claiming another snapshot. Each
   database operation releases its connection before destination I/O. Settings,
   Stop, edits and deletion never take that mutex. `files.rs` checks the approved
   directory and leaf name. It tries up to 32 collision candidates for new
   files and uses a no-clobber rename. Updates require a matching SHA-256
   digest of the existing regular file's filesystem identity and bytes.
6. After staging and syncing, `Claim::reserve` records the staged file's
   fingerprint in `pending_digest` conditional on the ticket, meeting, grant,
   settings version and format. Migration `20261219183130` adds just this
   nullable column; `digest` retains the confirmed fingerprint (empty for a
   first write). `Prepared::publish` rechecks the directory, staged file and
   old target. The worker rereads the local grant, then `Claim::current` checks
   the ticket and reservation one last time. A rejection withdraws the
   candidate and drops the staging file.
7. **Cancellation boundary:** once the final check authorizes the OS rename,
   it can finish despite a later edit, disable, folder change or deletion.
   `Claim::confirm` records the actual file only if the reservation still
   exists, and marks only the matching ticket saved. It never grants access,
   inserts a job or recreates a deleted receipt. A newer save remains queued;
   its publisher runs after the old one, so an older version can be visible
   until the new export succeeds. It cannot overwrite a newer export. The
   queue survives exit.

## Limits and verification

- The main WebView must run for rendering to progress. One render runs at a
  time, with a 90-second worker timeout, a 25,000-turn / 8 MiB saved-input
  limit, a 75,000-line guard for Word/PDF and a 32 MiB output limit. Unsupported
  Helvetica/WinAnsi text in PDF and invalid XML characters in Word fail with
  advice to choose a different format. These checks preserve the prior file.
- The filesystem and SQLite cannot share a crash-atomic commit. A hard stop
  can leave a staging file. If a rename has an uncertain outcome or the app
  exits before confirmation, the next authorized attempt accepts only the
  confirmed or pending file identity **and** bytes. It reports a conflict for
  external edits and replacements. A competing process can still race the
  final metadata check and rename. Use a trusted local directory. A stalled
  filesystem can delay subsequent automatic exports. The worker timeout
  applies to rendering only; saving to the library and revocation stay available.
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
  Windows sharing failures. Unix has a separate symlink test. The focused
  `auto_export::tests::publication::` group uses barriers at file sync,
  destination verification and rename handoff to simulate 5.6-second delays
  on real temporary files, beyond SQLite's five-second busy timeout. It checks
  an independent Stop save, edits, delete, disable and reopening, plus a
  dropped caller, a missing grant, a stalled folder change and recovery after
  a lost receipt acknowledgement.
- Local Windows checks used an isolated offline Rust harness with Tauri
  boundaries stubbed, plus an isolated Webpack worker bundle. Synthetic import,
  label and replacement persistence and a save/edit round trip in all five
  formats ran without audio or models. The integrated build and desktop checks
  still need to exercise the native picker, WebView worker loading, binary IPC,
  reload, tray behavior and filesystem permissions on each supported platform.
