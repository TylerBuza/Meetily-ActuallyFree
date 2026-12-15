# Summary-generated meeting titles

PR #39 removed the summary-to-meeting-title update; @ampersandru reported the
regression. `summary/service.rs` extracts a candidate title and `summary/run.rs`
commits it with an accepted summary before emitting completion to the frontend.
Cancelled or superseded summary completions do not run this update.

`summary/processor.rs::extract_meeting_name_from_markdown` accepts only a useful
leading H1, ignoring blank lines before it. It rejects empty/overlong names,
generic summary headings and unfilled template titles such as `<Add Title here>`.
It never searches later body headings for a name. No additional model request is
made: the existing summary template already requests a descriptive H1.

`MeetingsRepository::update_generated_meeting_title` updates the meeting and
legacy transcript-chunk display names together. Its SQL condition requires
`title_is_manual = 0`; a manual rename wins regardless of which operation commits
first. Automatically named meetings retain automatic provenance for later
regeneration. User-entered and user-selected group titles remain owned by the
user. Audio folders, transcript words and timestamps remain untouched.

The completion callback in `useSummaryGeneration.ts` already invokes
`onMeetingUpdated`; the meeting page refetches both its details and sidebar.
Tests cover title extraction/rejection, automatic-title persistence, chunk-name
synchronization, and manual rename precedence. End-to-end model-generated title
quality depends on the selected model following the summary template.

Verification: all three `generated_title` native CPU regression tests passed on
Windows. This validates extraction and persistence/ownership; it is not a live
summary-provider quality benchmark.

The corrected CPU/Vulkan/CUDA candidate was rebuilt as v0.2.18 (no extra version
bump), passed the Windows payload verifier and was installed locally. Its CUDA
executable matched the packaged hash; startup, enabled Nemotron, SQLite integrity,
existing meeting/transcript records, models and preferences were verified after
the upgrade. The app was reopened without debugging flags. The correction is
installed locally, not a published release; no live provider title-quality test
was performed during this qualification.

## Summary request timeout (#78)

**Settings → Summaries → Summary request timeout** offers 5 minutes (default),
1–1440 whole minutes, or **No timeout**. Save applies to the next run in any
meeting. This is a limit on **each request**. A long job can take more time
than the configured duration when it sends multiple requests. With No timeout,
Meetily waits for a reply, an error or Stop. A server, proxy or network can
still end the exchange. Stopping the local request cannot guarantee that a
remote server stops computing.

`SummaryTimeoutSettings.tsx` calls `api_get_summary_timeout` and
`api_save_summary_timeout` with the native `SummaryTimeout` representation
(`{"minutes": n}` or `"unlimited"`). The migration
`20261214000000_summary_requests.sql` adds a separate SQLite singleton so
the preference can be saved before choosing a model. No row means 5 minutes;
only explicit unlimited stores NULL. The UI, repository and SQL constraint
reject invalid durations. Saving model settings, credentials or a CLI path
does not write this row. A failed read blocks HTTP submission and a failed
save preserves the previous setting.

`SummaryRun::start` reads the preference once. `summary/processor.rs` passes
that run's `RequestPolicy` to each chunk, combination, final report, English
normalization and translation, including translation from cached English.
`summary/llm_client.rs::send_summary_request` wraps the entire asynchronous
exchange (send, headers, success JSON or error body) in a cancellable future
with a fresh, optional Tokio deadline. The async reqwest 0.11 client has no
default total deadline. Only expiry of the app timer reports the configured
seconds. Transport, parsing and HTTP errors, including 504, retain their own
diagnostics. A provider error during optional English normalization can still
use the first report; cancellation and app timeout are terminal even there.

This policy covers OpenAI, Claude API, Groq, OpenRouter, Ollama and Custom
OpenAI-compatible summaries. It adds no request parameters or reasoning
controls. Built-in generation (900 s), Claude Code CLI generation (300 s),
the shared Ask AI HTTP adapter (300 s), provider tests and model discovery
retain their independent limits. For example, the custom server test uses
30 seconds and Ollama metadata lookup uses 5 seconds.

### Job ownership, Stop and recovery

- `api_process_transcript` reserves a single native worker per meeting, stores
  a fresh `summary_processes.process_id`, and returns that UUID. A second
  start cannot replace the running job. `api_get_summary` returns the same
  `process_id`, status, result, edit flag, title and timestamps. The ID is
  `processId` in `summary-progress` events and in `api_cancel_summary` arguments.
- Stop before submission invalidates local preparation. During submission it
  waits for that exact ID. The native registry arbitrates Stop against the
  worker claiming the terminal write **before** SQLite I/O. A `true` reply
  signals the token; `false` means the ID is stale or the worker is already
  finishing. Neither reply is a terminal notification.
- `MeetingsRepository::delete_meeting` returns the process ID removed in the
  deletion transaction. After commit `api_delete_meeting` cancels only that
  meeting's matching **HTTP** job, using the provider classification captured
  at start. An unlimited HTTP request and a local run both have no app HTTP
  deadline, so the deadline alone cannot identify them. Built-in AI shares
  an untagged helper reply stream with other jobs and Ask AI; deletion lets
  its reader drain. Claude Code CLI also finishes under its own limit. Late
  results have no pending row to update. During setup, the transcript-chunk
  and pending-row inserts require an existing meeting, even with FKs off.
- The worker writes only a matching pending row. Completion commits result,
  edit reset, action-item marker reset and eligible automatic title together.
  Cancellation and failure preserve previous content, including edited text
  and edit provenance. A rejected write emits no success. If the terminal
  status itself cannot be saved, the next readable status can recover it as
  interrupted after the worker exits.
- `useSummaryGeneration.ts` and `lib/summary-watch.ts` own one status reader
  per open view. It polls pending work every 5 seconds without a job deadline;
  matching events wake a read. A committed snapshot decides what to display.
  Reads never overlap. Three consecutive IPC failures pause polling and show
  **Check again**; a known job remains stoppable. Opening another meeting
  disposes only that view's timer and listener. The sidebar refreshes titles
  for completions away from the meeting page.
- Reopening the page or reloading the WebView reattaches to a live native
  run. During native setup, a status read retries instead of presenting an
  older result before the new pending row is visible. After a process
  restart there is no worker to resume. A status read
  conditionally marks an ownerless pending row failed and restores previous
  content, including legacy rows with a NULL ID. Age alone never expires a
  live run. This uses the desktop app's single-instance ownership of its DB.

### Action extraction and edited results

`api_list_unsynced_action_meetings` lists only completed, unedited candidates.
The startup backfill in `lib/action-item-sync.ts` and the open `MeetingDocument`
use the data and `actionVersion` from one `api_get_summary` response. Native
code issues this version only for an unsynced, completed, unedited result.
It hashes the meeting ID, process ID (nullable on legacy rows), update time
and stored JSON bytes. This also distinguishes retries with identical text.

`api_sync_ai_action_items` takes `expectedVersion`, `items`, `sourceFingerprint`
and the optional stripped `summary`. `ActionItemsRepository::sync_ai` starts
`BEGIN IMMEDIATE` before rechecking eligibility and version. A mismatch returns
`false` without writing. A match commits the action rows, summary with
`original_markdown`, and sync marker together. A missing or unrecognized
section only records the marker; an explicit “None” section can clear untouched
AI items. User-created, edited and checked items survive extraction. The
meeting view applies a committed rewrite only to its source version, ignoring
late replies after a keystroke or a newer completion.

Startup backfill can finish after a view reads the source but before it
subscribes to changes. If the view's extraction loses and no matching event
has settled it, `MeetingDocument` makes one `api_get_summary` read. It accepts
only the same meeting and job (including matching legacy NULL IDs), completed
and unedited, with `actionVersion: null` and exactly the expected `markdown`
and `original_markdown`. A matching event and the read can update the clean
view at most once. A mismatch retires that source. There is no retry, write,
or rebroadcast from this check; a failed read leaves the display as-is.

`api_save_meeting_summary` is for manual edits, including edits after Stop.
It rejects the former unversioned `userEdit: false` path and pending rows.
Stop, failure and interruption prefer the pre-run backup before clearing it,
including when an older app already stripped the visible result mid-run.

### Synthetic verification

From the repo root with the native CPU build prerequisites configured:

```text
cargo test --locked --no-default-features -p meetily --lib -- summary:: generated_title database::manager::tests database::repositories::meeting::tests database::repositories::action_item::tests live_assistant::meeting_context_tests --test-threads=2
cargo test --locked --no-default-features -p meetily --lib -- custom_server_waits_past_five_minutes_only_when_requested --ignored
```

The ordinary loopback tests cover stalled headers, partial success and error
bodies, delayed responses, cancellation between requests and in language
passes, gateway errors, and a multi-chunk job exceeding a single request's
budget. The opt-in wall-clock test serves identical synthetic replies after
305 seconds to two Custom Server requests: default should fail at 300 seconds
and unlimited should finish. SQLite fixtures exercise migration, reopen,
unrelated settings saves, rollback, interrupted jobs and both sides of Stop
versus completion, including a deliberately blocked database connection.
`summary/run/tests.rs` combines a stalled unlimited loopback request with
deletion or stale backfill and Stop. Local-provider deletion tests check the
actual registry tokens, job IDs and late writes with synthetic results; they
do not start the helper or CLI. `database/repositories/action_item.rs` tests
legacy extraction, stale and duplicate reads, and rollback on marker failure.

From `frontend/`, `pnpm dlx bun@1.3.10 scripts/test-isolated.mjs` includes
`tests/settings/summary-timeout.test.tsx` and `tests/hooks/summary-recovery.test.tsx`.
They use mocked IPC and React interactions to cover validation, persistence
errors, delayed starts, navigation, Stop races, retry and more than 200 polls.
`tests/lib/action-item-sync.test.ts` and `tests/meeting/summary-actions.test.tsx`
exercise backfill, late replies, manual autosave and out-of-order list reads.
The missed-event fixture captures an old snapshot, announces extraction before
mount, then rejects the view's write. It checks that only the list still shows
the task, with one confirmation read and no repeated extraction. Other fixtures
delay that read across typing, regeneration, a new completion and navigation.
These tests exercise synthetic data, not live inference, a packaged WebView,
or provider-specific proxy limits.

Initial Windows qualification (`ec19c05`): 122 selected CPU tests passed. The
separately run 305-second loopback test also passed: the default request reported 300
seconds and the unlimited request returned the full reply, with identical
request bodies. All 37 isolated frontend files, standalone TypeScript and
the production static export passed. In the development browser preview,
zero disabled saving, 45 minutes saved, and No timeout survived leaving
and reopening the settings section. That preview uses in-memory IPC;
SQLite reopen is covered separately by the native fixtures.

Deletion/backfill follow-up on Windows: 128 selected CPU tests passed, plus
all 39 isolated frontend files, standalone TypeScript and the production
static export (12 pages). The 305-second probe was not repeated.
