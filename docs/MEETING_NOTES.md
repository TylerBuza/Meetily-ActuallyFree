# Your notes: recording handoff and saved meetings

## Reproduction

On `ba2d0ce`, nine of the first ten synthetic React cases failed. The
meeting-details route unmounts its document while waiting for matching
metadata. Leaving A with “Plan: ship Friday”, editing B and returning to A
before A's write committed showed “Plan” even after that write finished.
In another case the first write (“Draft”) completed after “Final decision”
and replaced it. An earlier acknowledgement could also display **Saved**
while a later write was outstanding.

`NotesEditor` accepted input during Markdown import and during a 60 ms
initialization delay, but ignored those edits. A slow conversion could pair
old Markdown with newer blocks. Failure on the first conversion sent
`markdown: null, json: null` for a nonempty edit. Failed reads opened a
blank editor; failed saves lost the draft on leaving. The positive control,
explicitly clearing all text, saved an empty row.

On `18e98e6`, the editor alone passed its 17 cases, but Stop announced the
new meeting, waited for group assignment, then upserted the live notes. With
group filing held, the saved-meeting writer acknowledged “Edited” and the
row contained “Edited”. Releasing filing replaced it with “During call”.
The first seven additional editor cases also failed: a damaged JSON-only
row opened blank, failed saves were hidden behind Ask AI, and successful
deletion left drafts and late callbacks alive. A library delete followed by
unmount dispatched another notes write; the sidebar left the active meeting
when only the *other* member of a batch was deleted.

## Recording handoff

- `components/recording/LivePanel.tsx` passes synchronous BlockNote snapshots
  to `lib/live-session.ts`. The session owns the latest edit and 400 ms
  local-storage debounce. Navigation flushes it; Stop makes the panel
  read-only. If conversion is still pending, `lib/note-snapshot.ts` renders
  that revision's blocks. Late conversions and teardown cannot repopulate a
  finished recording's slot.
- `hooks/useRecordingStop.ts` passes optional `initialNotes` to
  `services/storageService.ts` → `api_save_transcript` → native
  `TranscriptsRepository::save_transcript`. `MeetingNotesRepository` inserts
  the seed **inside the creating transaction**, before any reader can see
  the new meeting, including readers that race the IPC reply. Group filing,
  refresh and navigation never write that row. No schema change.
- No draft gives `notes_saved: null`; a deliberate clear sends a present
  object with two null fields. Only `true` confirms a supplied draft. A
  notes-only insert failure rolls back its savepoint and returns `false`
  with the committed transcript. A failed meeting commit rejects the call
  and leaves the recording unmarked. Failed or unconfirmed notes stay in
  the existing `af-live-notes` slot. A persistent **Copy notes** action
  holds the original Markdown (JSON text for blocks without Markdown) for
  manual recovery; there is no blind retry over later edits. A subsequent
  recording reuses the slot, but the action retains its own snapshot.

## Ownership

- `frontend/src/components/meeting/MeetingDocument.tsx` keys `YourNotes` by
  meeting ID. `hooks/meeting-details/useMeetingNotes.ts` reads the initial row
  through `lib/workspace-api.ts` with `forEdit: true`. Like export, this
  rejects malformed JSON when no readable Markdown remains. Other readers
  retain their best-effort behavior. A missing or cleared row opens blank.
  Invalid block shapes and BlockNote import failures fall back to readable
  Markdown; an unreadable only copy shows **Retry** instead of an editor.
  Reads and imports from a closed view cannot populate the next one.
- `components/editor/NotesEditor.tsx` mounts the editable draft only after
  initialization. Its `onDraft` hands off the exact BlockNote JSON and that
  snapshot's conversion promise together, before waiting for Markdown.
  The writer uses `blocksToMarkdown` on the same blocks if conversion fails
  or returns no text. Nontext blocks survive; empty paragraphs with no child
  content clear both fields.
- A writer belongs to one meeting. It debounces for 800 ms and flushes on
  leaving. At most one `api_save_meeting_notes` call per meeting is in flight;
  intermediate edits coalesce into the latest draft. Only that draft's
  acknowledgement can display **Saved**. A quick reopen joins the writer
  and starts from its blocks. After success the next visit reads SQLite again.
- Failure keeps the latest edit, including a clear, with **Retry save** in
  the section. Because the tab stays mounted behind Ask AI, visibility and
  attachment are tracked separately. Hiding or leaving an unresolved failure
  shows one actionable notification. A new edit, retry or deletion retires it.
- The header, sidebar and library use `lib/meeting-actions.ts`. Each confirmed
  deletion immediately emits a `notes` change with `deletedMeetingId`, retires
  the matching failed live slot and cancels the writer, even mid-batch. Only
  successfully deleted IDs are returned for refresh/navigation. An in-flight
  native write cannot be recalled: the upsert selects its meeting in the
  **same SQL statement**, so a completed delete wins even without SQLite FK
  enforcement. A failed deletion retains the draft and retry.

## Verification and limits

Run separately from `frontend/`:

```text
pnpm dlx bun@1.3.10 test tests/meeting/notes.test.tsx
pnpm dlx bun@1.3.10 test tests/meeting/notes-handoff.test.tsx
pnpm dlx bun@1.3.10 test tests/meeting/notes-delete.test.tsx
pnpm dlx bun@1.3.10 test tests/meeting/summary-actions.test.tsx
pnpm dlx bun@1.3.10 test tests/meeting/export.test.tsx
pnpm dlx bun@1.3.10 test tests/hooks/recording-start.test.tsx
pnpm dlx bun@1.3.10 test tests/lib/blocknote-markdown.test.ts
```

The 24 editor, 11 handoff and 3 deletion cases passed locally. React fixtures
use Tauri `mockIPC`, controlled timers and editor events. They mount the
production document, live panel, Stop hook, sidebar, library and header across
the three suites. They cover Save before the group reply, clear before Stop's
IPC reply, unavailable storage, failed/missing receipts, hidden retries,
partial deletion, pending conversions and stale callbacks. A separate React
DOM smoke check with real BlockNote 0.36.0, jsdom 25.0.1 and mocked IPC passed:
formatted JSON hydration without writes, edit/reopen, Select All → Delete,
legacy partial blocks, invalid blocks with and without Markdown, live staging
and read-only Stop.

Native filters for the coordinated gate, from `frontend/src-tauri/`:

```text
cargo test --lib meeting_notes
cargo test --lib save_links_live_named_speaker_for_enrollment
```

Both filters passed (4 + 1) in an isolated offline SQLx harness using the
repository sources, production migrations and synthetic in-memory SQLite.
Checks include read errors, initial insert and edit, rejecting a second seed,
deletion with foreign keys disabled, an `AFTER INSERT` trigger raising `FAIL`
while preserving the transcript, and saving without notes. This targeted
harness excludes Tauri command wiring and the app build.

Pending saved-editor drafts and recovery actions live only in the same WebView.
Reloading or closing the app can lose them. The recorder's single existing
local slot is best effort; a clipboard copy is not a rich-editor restore.
Other readers, including export, see committed rows. No independent-window
coordination, crash-recovery import of live notes, physical recording or
installed desktop client was qualified here.
