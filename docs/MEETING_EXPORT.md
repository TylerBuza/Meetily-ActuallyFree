# Meeting export: selected sections and complete reads

On `5ff89c4`, the real `exportMeetings` → `exportSummaryAs` path returned
`true` and wrote a combined Markdown file when the second meeting's notes read
rejected. Its other sections were present, but its notes were missing. A second
fixture reported two rows on the first read and three on the next; the export
wrote two rows despite `has_more: true`. Both replaced an existing in-memory
document. Only the Tauri IPC boundary was simulated for these reproductions.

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
```

All 29 tests passed with synthetic data. The combined-file tests use Tauri
`mockIPC` for reads, picker and write, including a later-item failure and a
successful dialog retry. They inspect Markdown, text and JSON content and smoke
check the PDF and Word bytes. Single-meeting tests intercept save and clipboard
calls. This does not exercise an installed WebView, real files or SQLite.
Separate section reads do not provide a transaction across a meeting, and
the frontend cannot detect changes or corruption hidden by a valid-looking IPC
response. Native file-write atomicity after a successful read is outside this check.
