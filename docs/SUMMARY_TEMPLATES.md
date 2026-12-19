# Summary templates (#20)

**Settings → Summaries → Summary templates** lists the effective default first.
Choose **Set as default** on a built-in or custom template. **New template**,
**Edit** and **Delete** manage custom files. The same list and editor are
available from **AI summary → Options → Create or edit templates** in a meeting.
Choosing a template in the meeting picker changes that meeting view only.
Selecting the default row resumes following the saved setting. Changing templates
leaves saved summaries, notes and action items alone.

In either editor, Escape, clicking outside, **Close** and **Cancel** ask before
discarding unsaved changes. **Keep editing** has initial focus. Pressing Escape
or clicking outside the confirmation also keeps the draft and any save error.
**Discard changes** closes only the editor and leaves the saved template alone.
An unchanged or reverted draft closes directly.

## Ownership and submission

- `SummaryTemplateSettings.tsx` and `MeetingDetails/TemplateEditorModal.tsx`
  share the IPC client in `frontend/src/lib/summary-templates.ts`. The client
  waits for a pending write across navigation and notifies mounted lists on
  success. `useTemplates.ts` ignores superseded reads, scopes overrides by meeting
  ID and clears a deleted choice. List and editor load failures offer retry.
- `TemplateEditorModal` compares the draft to the blank or loaded definition
  when Radix requests dismissal. The editor stays mounted during confirmation
  and while a save is pending. Only a successful save or explicit discard
  closes a changed draft. Drafts live in memory until the editor unmounts;
  reloading or exiting the app loses unsaved changes.
- The editor uses `ConfirmDialog` with `initialFocus="cancel"` and restores
  focus to the previous control on **Keep editing**. `TemplateList` tracks
  the button that opened the editor. `MeetingDocument` passes the **Options**
  button to `onManageTemplates` because the popover closes when the manager opens.
- `app/meeting-details/page-content.tsx` passes the displayed selection to
  `MeetingDocument` and the explicit override to `useSummaryGeneration.ts`.
  Generate, Regenerate and the post-call auto-summary effect all submit
  `templateId: null` unless there is an override. The existing recording-source,
  auto-summary, status, Labs and post-call gates still determine **when** to run.
- `summary/commands.rs::api_process_transcript` reserves the meeting, then
  resolves the ID and instructions before saving chunks or resetting the
  summary row. A failed lookup releases the reservation. A cold start can
  proceed before the picker replies. `summary/service.rs` takes that snapshot
  into the worker. Subsequent edits or deletions affect the next submission.
- `summary/templates/types.rs` renders the section titles, instructions and
  formats for the chosen model. Template names, descriptions and IDs stay
  local. The existing English cache records `english_cache.source.template_id`
  and a fingerprint of the rendered template. List, paragraph and single-line formats
  now have explicit instructions, so a format-only edit changes the fingerprint.
  On the next translation request an older cache with a different fingerprint
  requires a fresh English pass. No meeting metadata migration is required.

## Storage and commands

`frontend/src-tauri/src/summary/templates/loader.rs` uses
`paths::install_data_root()`. Custom JSON files live in `templates/`, and
`summary-template-default.json` holds one JSON string (the template ID). These
files are independent of model credentials, language, and request timeout.
The catalog matches IDs against discovered files. Existing custom files take
precedence over bundled resources and then embedded templates. The
[template schema](../frontend/src-tauri/templates/README.md) also supports
manually supplied files.

- `api_list_templates` returns `id`, `name`, `description`, `isCustom` and
  `isDefault` together. `api_get_template_details` retains the section titles
  and returns `definition` for editing, including formatting hints and extra
  JSON fields.
- `api_save_custom_template` validates before writing. Creation uses a fresh
  opaque ID and refuses collisions. An update requires `editing: true` and an
  existing custom file. A rename preserves its ID. Built-ins have no edit or
  delete action.
- `api_set_default_template` validates the selected ID before replacing the
  preference. `api_delete_custom_template` clears a matching preference before
  removing the file, restoring the preference if removal fails. The native
  catalog serializes these operations on the blocking pool. Writes use a
  temporary file in the destination directory and an atomic rename.
- Missing, malformed or stale preferences fall back to `standard_meeting`.
  A broken override of Standard falls back to its embedded definition. An
  unavailable explicit override fails before submission. An I/O error reading
  the preference is reported so the user can retry.

## Verification and limits

Run the Bun files in **separate processes** from `frontend/`:

- `tests/settings/summary-templates.test.tsx` exercises both lists, new and
  edited drafts, dismissal and explicit discard, failed and pending saves,
  stale reads and navigation during a write. It renders portal children
  inline; verify actual focus and event handling in a browser as well.
- `tests/hooks/summary-recovery.test.tsx` checks submissions before the picker
  loads, pending writes, navigation, Stop and per-meeting overrides. A rejected
  override must leave an edited summary intact.
- Related regressions: `tests/lib/meeting-summary-policy.test.ts`,
  `tests/lib/summary-language-preferences.test.js`,
  `tests/settings/summary-timeout.test.tsx`, `tests/meeting/notes.test.tsx`
  and `tests/meeting/summary-actions.test.tsx`.

Native filter `summary_template_` covers temporary-directory catalog tests and
`summary::processor::http_pipeline_tests::summary_template_saved_default_and_override_reach_the_provider_prompt`.
The latter checks the real outgoing system prompt against a loopback HTTP
server using a synthetic transcript. `summary::service::tests::` covers cache
reuse and invalidation, including a format-only edit. No model or recording
is needed.

In Settings and the meeting manager, change a section and press Escape. Check
that Tab and Shift+Tab stay inside the confirmation, Enter on **Keep editing**
returns to the editor, and Escape closes only the top layer (including an open
section format menu). Repeat with the overlay, **Close** and **Cancel** after
a failed save. Verify retry saves once, and that saving or discarding returns
focus to **New template** or the corresponding **Edit** button. Closing the
meeting manager itself should return focus to **Options**.

For a desktop smoke test, create a template with a distinctive section,
select it as default, rename it, restart, then finish a test recording with
automatic summaries enabled. Verify the picker, a one-meeting alternative,
and the fallback after deleting the default. The model controls adherence to
the requested structure. The UI shows the selection for the next run; old
summaries have no guaranteed historical template label. External file changes
are discovered on a fresh catalog read. The write lock is process-local, and
clearing a preference and deleting its file are separate filesystem operations.
