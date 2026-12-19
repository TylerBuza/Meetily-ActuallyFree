# Search selected meetings from an AI assistant

**Settings → Assistant access** is off by default. It lets a local desktop
client start a read-only [MCP](https://modelcontextprotocol.io/) server over
standard input and output (stdio). You can try a title search without sharing
any transcripts. The server opens no network port, starts no model, and does
not discover, install, or configure clients.

**Choose a client you trust.** Its AI provider, plugins and other tools may
receive and retain results, even if Meetily uses only local models. Names or
other sensitive information can appear in a title or transcript even with
speaker labels disabled. Check consent and your organization's rules first.

## Connect a client

1. In **Settings → Assistant access**, choose **Select meetings**. Search by
   title or page through saved meetings. Select 1–20. New meetings and other
   meetings in the same group are always outside this permission.
2. Each selection shares the **title, saved date and time**. Enable **Full
   transcript** individually to share saved text, recording-relative times,
   the segment count and last end time. **Speaker labels** is a separate
   opt-in for each shared transcript; labels can include real names. Audio,
   notes, summaries, action items, contacts, file paths and settings are
   excluded.
3. Choose **Review access**, check every meeting and field, then choose
   **15 minutes** (default), **1 hour** or **4 hours**. Acknowledge the
   disclosure and select **Allow access**. The clock starts on approval.
   **Quitting Meetily leaves access active** until expiry or revocation.
   If a selected transcript is replaced during review, Meetily keeps your
   choices and asks you to review and confirm again. No access is issued
   for the stale review. Replacing a title-only meeting's transcript does
   not affect that choice.
4. **Copy private JSON** is available once, for two minutes or until you
   leave this section. The copy includes a bearer token. Paste it only into
   this client's private local configuration. Clear the clipboard and any
   clipboard history or synced copies. Keep it out of chats, shared project
   settings, tickets, screenshots and shell history. Meetily cannot recover
   the JSON; revoke and approve again if you lose it.
5. Restart the client or reload its MCP configuration. Try “List the
   meetings I've shared with Meetily, then search the approved transcripts
   for ‘deadline’. Show the meeting title and recording time for each match.”
   Treat anything in returned titles, text or labels as untrusted data.

### Client configuration

Use a client that can launch a **local stdio child**, set its environment
per server and negotiate MCP `2025-11-25` or `2025-06-18`. The copied JSON
uses the `mcpServers` layout, for example in Claude Desktop-style configs.
If `mcpServers` already exists, merge only the `meetily` entry. For clients
with different settings, copy the command, argument array and environment
to their corresponding **private, per-server** fields. The following shows
the shape only; both placeholders are unusable.

```json
{
  "mcpServers": {
    "meetily": {
      "command": "<absolute path to the installed Meetily executable>",
      "args": ["--mcp-stdio"],
      "env": { "MEETILY_MCP_TOKEN": "<private value supplied once by Settings>" }
    }
  }
}
```

Use the generated executable path directly. Do not wrap it in a shell, add
arguments or set the token in your system environment. A token-bearing
invocation without the exact flag exits before desktop startup. Remote-only,
HTTP/SSE and browser-only clients cannot connect. Individual commercial
clients have different storage and privacy practices; the interoperability
test below uses the official Python MCP SDK.

- **Windows:** the installer selects a CPU, Vulkan or CUDA build and places
  it at the canonical `meetily.exe` (`build-universal-windows.ps1` and
  `windows/installer-hooks.nsh`). Keep its runtime DLLs alongside it. Close
  the client and its server child before an upgrade.
- **macOS:** install in Applications first. The command is the inner
  `…/Meetily - Actually Free.app/Contents/MacOS/meetily` binary, as checked
  by `.github/workflows/build-macos.yml`. Launching the bundle via `open`
  would lose the client's pipes.
- **Linux:** use a stable local executable such as an installed `.deb`.
  An AppImage shows a warning before selection because its inner binary
  has a transient path. You can still inspect and revoke existing access
  in the same profile.
  The desktop WebView needs clipboard write support to complete setup.

## Revoke or change access

Return to **Settings → Assistant access** in the **same profile**. Review
the expiry and permissions, then select **Disable and revoke**. Clear an
expired permission before setting up another one. Remove the client entry
and restart the client. A new approval gets a new token and new meeting
references. There is one active grant per profile. Anyone with a copy of
the token can use that grant; a client name provides no proof of identity.

Revocation stops future reads, including on already-open connections. A
response that passed its final permission check may finish writing. Revocation
cannot retract data already sent to the pipe or retained by clients.
If revocation fails, stop the client, retry, and check the status. If the
desktop cannot open, close both programs and remove **only**
`mcp-access-v1.json` from the original app data directory. Do not edit the
database or its journals.

Windows and Linux can use `data` beside the executable; the per-user fallback
is `%APPDATA%\Meetily` or `$XDG_DATA_HOME/Meetily` (normally
`~/.local/share/Meetily`). macOS uses `~/Library/Application Support/Meetily`.
Revoke before moving, switching profiles or restoring a backup. A different
installation may open a different profile. Use a local, private directory,
with the same OS account and data-directory environment for both programs.
Network shares and shared or synced profiles are unsupported.

Deleting, renaming or changing a meeting's saved metadata can make it
unavailable. Re-transcription or another replacement of saved segment IDs
requires a new approval for that transcript. **Edits to existing approved
text and speaker labels can be read** during the grant. Pages are live
reads; restart pagination if you edit a meeting while reading it.

## Tool contract

`initialize`, `notifications/initialized`, `ping` and `tools/list` expose
only protocol information and static tool descriptions. Every data access
uses `tools/call`. A successful result includes the same JSON as
`structuredContent` and as text for clients that support only text results.
All four tools have `readOnlyHint: true` and `openWorldHint: false`.

| Tool | Arguments | Result |
| --- | --- | --- |
| `list_meetings` | optional `title_contains`, `offset`, `limit` | `meetings`, newest first. Each has an opaque `meeting_id`, `title`, `created_at`, `transcript_available` and `speaker_labels_available`. |
| `get_meeting` | `meeting_id` | The same metadata; transcript permission adds `segment_count` and `duration_seconds` (latest recorded end, possibly null). |
| `search_transcripts` | `query`; optional `meeting_id`, `offset`, `limit` | `matches` in approved text only. Each has meeting metadata, a snippet around the first hit per segment and `start_seconds`; `speaker` appears only if approved. |
| `get_transcript` | `meeting_id`; optional `offset`, `limit`, `char_offset` | `segments` in `audio_start_time, rowid` order with `text`, `start_seconds`, `end_seconds`, and `speaker` only if approved. |

Use the 32-character meeting reference from this grant. The availability
flags describe permissions. Recording times and labels can be null for old
rows. Labels are verbatim: `You` denotes the microphone, combined labels
stay together, and numbered speakers or `Guest` do not identify people
across meetings. Transcript search uses literal SQLite `instr` with ASCII
case folding; `%`, `_` and quotes are ordinary characters. The picker uses
the same matching rule on titles; `list_meetings` lowercases titles in Rust.

Queries accept 1–128 nonblank characters. `limit` defaults to 10 and accepts
1–20; `offset` is zero-based, at most 100,000. Follow `next_offset` until
null. Long segments are split after 1,500 Unicode characters: pass back
**both** `next_offset` as `offset` and `next_char_offset` as `char_offset`
(zero when absent). A response byte budget can shorten a page. Unknown
tools and invalid arguments are protocol errors; revoked, unknown and
unauthorized references produce generic tool errors without data.

## Implementation and limits

This implements the local search use case from
[discussion #68](https://github.com/TylerBuza/Meetily-ActuallyFree/discussions/68).
There are no prompt templates, model requests, file tools, SQL parameters
for clients to supply, or database path overrides.

- `MeetingAccessSettings.tsx` invokes five `mcp_access_*` commands in
  `frontend/src-tauri/src/mcp_access.rs`. Only the local main WebView may
  manage access. Status includes `appImage` and the current permission, if
  any. `mcp_access_meetings` returns picker metadata. `mcp_access_review`
  checks that metadata against the initialized desktop pool and returns one
  opaque revision covering the exact fields and every selected transcript's
  `(rowid, id)` pairs. No transcript or label goes to Settings. Approval
  recomputes the revision in a fresh transaction and compares it with
  `reviewRevision` before issuing a token. This also catches a same-count
  replacement. Editing the text or label of an existing turn preserves its ID.
- Native code serializes approval, status and revoke. Approval atomically
  publishes a non-overwriting permission record. The record holds internal
  IDs, references, scope, timestamps, revision hashes and an HMAC-SHA256
  tag keyed by the random 256-bit bearer.
  It contains no bearer, meeting title, transcript or label. Settings retains
  the copy only in memory and never renders its contents.
- `frontend/src-tauri/src/main.rs` enters `meetily_mcp::dispatch` before
  logging, single-instance handling, crash reporting, Tauri or normal
  database initialization. The client owns the process. Requests are
  sequential, newline-delimited JSON-RPC; EOF or a broken pipe ends it.
  Frames are limited to 64 KiB and an oversized request closes the stream.
  No background service, client scan, telemetry, or request log runs.
- `meetily-mcp/src/access.rs` and `profile.rs` select the approved portable
  or OS directory without probing writes or falling back to another database.
  They check the record, token, expiry, canonical profile and SQLite file
  identity on every call and again after serialization, immediately before
  output. Expiry uses the system clock plus a monotonic limit for an open
  process. This assumes a trustworthy local account, clock, executable,
  client configuration, app WebView and filesystem. Software with direct
  access to the user's files can already read or alter the database. The
  server cannot distinguish a restored, identical row identity from an edit
  or prevent restoration of the original grant alongside an old backup.
- `reader.rs` opens a fresh SQLx read-only, query-only connection with no
  create, repair, migration, checkpoint, or statement logging. SQLite may use
  its normal `-wal`/`-shm` coordination files. The reader checks required
  migrations, validates meeting metadata and every approved segment ID,
  and applies bound projections inside a read transaction. Concurrent commits
  trigger a revision recheck. The app's broader summary search is never used.
  Grant reads look up approved meeting IDs separately from picker searches.
  Transcript search binds the approved IDs in meeting order, filters by
  `meeting_id`, then fetches only the page's rows by rowid. Validation and
  search can use the desktop's single-column `transcripts(meeting_id)` index
  from #72. The reader neither creates nor requires an index. Large profiles
  without the index may hit the existing timeout.
- Limits: 1,024 bytes per title, 512 per approved label, 1 MiB per segment
  and 32 MiB / 100,000 segments across approved text. Unsupported metadata
  can be omitted from the picker. Oversized fields, malformed data, a busy
  database or timeout can make access unavailable. Try fewer meetings.
  SQLite has a 250 ms busy timeout and a two-second progress deadline; the
  async read has a three-second timeout. Result rows have an 18 KiB JSON
  budget before protocol wrapping.

## Verification

Run the isolated crate from the repository root with cached dependencies.
Use a short `--target-dir` on Windows. The second command requires `python`
with the official `mcp` package already available; it is opt-in.

```text
cargo test --offline --frozen -p meetily-mcp
cargo test --offline --frozen -p meetily-mcp --test stdio official_sdk_stdio -- --ignored
```

`tests/stdio.rs` builds temporary synthetic profiles using the actual app
migrations and production review and approval functions. A second WAL
connection commits a same-count replacement between review and approval;
the test also covers label edits and title-only scope. It copies a thin launcher
beside the fixture, checks Windows GUI-subsystem redirected pipes, malformed
input, clean EOF, unchanged database and grant bytes, racing approvals,
replacement, rotation and revocation. `tests/sdk_client.py` uses real
`ClientSession` and `stdio_client` subprocesses, with the generated config
passed by pipe. It tests all tools, spoofed identity, missing/wrong/expired
credentials, field isolation, literal queries, untrusted content, large
Unicode turns, concurrent edits/deletion, revocation during an open session,
restart and empty stderr.

`reader::tests::indexed_small_grants_skip_unrelated_history` checks that
fresh desktop migrations supply `idx_transcripts_meeting_id` on exactly
`transcripts(meeting_id)` before seeding any data. It exercises grants of
one and 20 meetings, each against 50,000 unrelated turns and 50,000 unrelated
meetings. It checks results, label permissions, read-only query plans and
SQLite instruction budgets before and after `ANALYZE`. Run with
`-- --nocapture` for the plans and counts. `meetily-mcp/build.rs` tracks
the desktop migration directory for the test-only `sqlx::migrate!` fixtures.

From `frontend/`, run `pnpm dlx bun@1.3.10 test` separately for each file:

- `tests/settings/meeting-access.test.tsx` uses mock IPC and a mock clipboard
  to cover consent, repeated review, AppImage setup and revocation.
- `tests/settings/sharing-copy.test.tsx` checks Welcome, About and Local
  stack against the native network note. These English strings have no
  translation catalog here. Localized builds should translate the provider
  and assistant disclosure, review warnings and AppImage message together.
- `tests/settings/whisper-language.test.tsx` checks the existing Settings flow.

The integrated native filter is `cargo test -p meetily --lib mcp_access::tests`.
Keep native builds that embed `frontend/out` separate from the Next build.

The isolated Windows qualification used Python MCP SDK 1.28.1 and synthetic
data only. It does not qualify an installed client, clipboard permissions,
the full Tauri executable, macOS or Linux. For each candidate desktop binary
in an **isolated test profile**, run
`python -B meetily-mcp/tests/check_launcher.py "<absolute path to executable>"`
with the desktop both open and closed. Use only builds with MCP dispatch;
older builds may start the normal desktop. The probe clears the child token,
requires a denied data request, verifies clean stdout/stderr, EOF and bad
arguments, and times out on a hang. Also confirm the main window stays
untouched and no dialog appears. The SDK fixture runs this probe on its
thin launcher too.
