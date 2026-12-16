# Saved meetings: Your notes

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

## Ownership

- `frontend/src/components/meeting/MeetingDocument.tsx` keys `YourNotes` by
  meeting ID. `hooks/meeting-details/useMeetingNotes.ts` reads the initial row
  through `lib/workspace-api.ts`. A missing or cleared row opens blank. A
  rejected read or Markdown import shows **Retry** instead of a blank editor.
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
- Failure keeps the latest edit, including a clear, and offers **Retry save**
  in the section or in a notification if the view has closed. Further typing
  supersedes that draft. The native `MeetingNotesRepository` still owns the
  `meeting_notes` row and the existing `api_get_meeting_notes` / save commands.

## Verification and limits

Run separately from `frontend/`:

```text
pnpm dlx bun@1.3.10 test tests/meeting/notes.test.tsx
pnpm dlx bun@1.3.10 test tests/meeting/summary-actions.test.tsx
pnpm dlx bun@1.3.10 test tests/lib/blocknote-markdown.test.ts
```

All 17 notes, 10 summary-action and 3 conversion tests passed locally. The
notes suite mounts the production document and editor with a BlockNote event
double, controlled timers and Tauri `mockIPC`. It holds and rejects individual
reads, conversions and writes, including a failure after switching meetings
and retrying while editing another. A separate React DOM check in jsdom 25.0.1
used the actual BlockNote 0.36.0 editor, the notes hook and mocked IPC.
“Plan **Friday**” loaded without a write, inserting “ - ship” and leaving
saved the formatted edit, reopening restored it, and Select All → Delete
sent two nulls.

Pending or failed edits live only in the same WebView, one latest draft per
affected meeting. Reloading the WebView or closing the app can lose uncommitted
edits. Other readers, including export, see committed rows. These checks cover
the saved-meeting editor, not concurrent independent WebViews, recording-time
notes, native SQLite faults or an installed desktop client.
