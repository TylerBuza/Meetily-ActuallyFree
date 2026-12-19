# Meeting export: selected sections and complete reads

For the separate opt-in workflow, see [Automatic export](AUTOMATIC_EXPORT.md).
It shares the transcript validation, saved summary decoder, section formatting
and encoders below. Each automatic document uses one committed meeting snapshot
and a destination approved in Settings → General.

On `5ff89c4`, the real `exportMeetings` → `exportSummaryAs` path returned
`true` and wrote a combined Markdown file when the second meeting's notes read
rejected. Its other sections were present, but its notes were missing. A second
fixture reported two rows on the first read and three on the next; the export
wrote two rows despite `has_more: true`. Both replaced an existing in-memory
document. Only the Tauri IPC boundary was simulated for these reproductions.

On `c389e8f`, two native reads could still look empty. In a migrated in-memory
SQLite database, a synthetic meeting had no notes Markdown and truncated
`meeting_notes.notes_json` (`[{"type":"paragraph","content":"fixture"`).
Its `summary_processes` row had `status = 'failed'`, `user_edited = 0`
and a truncated saved `result`
(`{"markdown":"fixture"`). `MeetingNotesRepository::get` returned just
`updatedAt`; `summary::commands::summary_snapshot` returned `data: null`.
Passing those replies through the IPC mock to `exportMeetings` with each
section selected alone produced two successful title-only saves. With strict
reads, both reported the meeting and section, opened zero pickers and left
the existing destination intact.

## Ownership

- All meetings and the sidebar use `ExportMeetingsDialog` → `lib/meeting-export.ts`.
  One or several meetings share **one** destination. Progress counts prepared
  meetings. A rejected or incomplete selected section stops preparation before
  the native save picker. The error names the section and meeting, and the dialog
  stays open for retry. Cancellation returns `false`; only a successful write
  returns `true` and closes the dialog.
- Only checked sections are read. Absent or cleared notes, an empty action list,
  an unavailable summary and zero transcript rows still omit their headings.
  A meeting with no populated sections keeps its title and metadata. A failed
  generation can retain an earlier summary; a completed job missing its result
  fails the read. Nonempty Markdown takes precedence over saved blocks. Export
  can render BlockNote-only notes and summaries and legacy summary sections;
  a cleared summary never pulls text from `original_markdown` or `english_cache`.
- Only `meeting-export.ts` sets the optional `forExport: true` on
  `api_get_meeting_notes` and `api_get_summary`. Notes reject malformed nonblank
  JSON when there is no usable Markdown. Summary export reads the committed
  row via `SummaryProcessesRepository::get_summary_data`, bypassing the
  interrupted-job writes in `SummaryRun::status`. A backup without a result,
  or a pending result that differs from its backup, stops export for recovery
  by the normal status reader. Editor reads and status polling keep their
  original behavior. Export decode errors omit the stored content.
- As with `visible_summary_text`, summary text starting with `{` or `[` after
  whitespace must parse as structured data, including inside a JSON string.
  If the outer string itself fails to parse, export also checks for an escaped
  first key and colon in an object or first BlockNote block. A quote alone
  still permits legacy Markdown, including quoted links. Truncation before
  that key and colon cannot reliably be distinguished from quoted prose.
- `lib/meeting-export-content.ts` also serves meeting details
  (`hooks/meeting-details/useCopyOperations.ts`), which uses the current summary
  and saved transcript. `api_get_meeting_transcripts` supplies a count and rows
  in each native snapshot. The reader checks page size, `has_more`, matching
  totals and distinct row IDs before file or clipboard output. Markdown
  attendees and body use the same rows. The existing speaker and recording-time
  renderers still format the original transcript.

## Local qualification

Run separately from `frontend/`:

```text
pnpm dlx bun@1.3.10 test tests/meeting/export.test.tsx
pnpm dlx bun@1.3.10 test tests/markdown-export.test.tsx
pnpm dlx bun@1.3.10 test tests/lib/exportMarkdownFrontmatter.test.ts
pnpm dlx bun@1.3.10 test tests/lib/summary-markdown.test.ts
pnpm dlx bun@1.3.10 test tests/meeting/summary-actions.test.tsx
pnpm dlx bun@1.3.10 test tests/hooks/summary-recovery.test.tsx
```

The initial four files passed 29 tests. The strict-read follow-up passed
12 export, 10 summary actions and 16 summary recovery tests. Combined-file
tests use Tauri `mockIPC` for reads, picker and write, including a later-item failure and a
successful dialog retry. They inspect Markdown, text and JSON content and smoke
check the PDF and Word bytes. Single-meeting tests intercept save and clipboard
calls.

On `b32023b`, saving a stringified `{markdown, summary_json}` through
`update_meeting_summary` and cutting the stored value at `"{\"markdown\":\"fixture`
made the exporter write the literal fragment. The same synthetic SQLite → IPC
mock → Markdown check now reports the meeting and section with zero picker
or write calls. The intact value, quoted Markdown, a quoted link and a
JSON-encoded string all exported their expected text.

Native filter from the repository root: `cargo test -p meetily --lib meeting_export_`.
The four regressions in `database/repositories/meeting_notes.rs` and
`summary/run/tests.rs` use migrated synthetic SQLite fixtures, including
query-only reads. They cover malformed blocks, Markdown fallback, absent and
empty values, malformed and double-encoded results across job states, legacy
text and pending backups. All four passed in an isolated Rust harness compiling
the relevant source functions and tests with the app's migrations. This check
did not build the Tauri library or exercise an installed WebView or real files.
Separate section reads do not provide a transaction across a meeting. Native
file-write atomicity after a successful read is outside this check.
