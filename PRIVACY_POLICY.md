# Privacy Policy — Meetily — Actually Free

**Short version: your meeting data stays on your machine unless you choose to
share it. An assistant you authorize can send results to other services.**

## What we collect

Meetily — Actually Free has **no automatic analytics, telemetry, or phone-home
behavior**. There is no account, no sign-in, and no usage tracking. The app does not
automatically send your audio, transcripts, summaries, crash reports, or usage data to
us or anyone else.

## Where your data lives

- **Audio recordings, transcripts, summaries, and settings** are stored **locally** on your
  device (a SQLite database and files in your app data directory).
- **API keys** you enter (if you choose to use a cloud AI or transcription provider) are
  stored locally and used only to talk directly to that provider.
- **Assistant access (MCP)** is off by default. If enabled, the local permission
  record contains meeting identifiers, field permissions, expiry and verification
  data. Meetily supplies a private client configuration once. Its bearer token can
  be retained by your client, clipboard history or clipboard sync.

## When data leaves your machine

Data leaves your machine only when **you** explicitly choose an action that sends it:

- If you select a **cloud AI provider** (Claude, OpenAI, Groq, OpenRouter, or a custom
  endpoint), the transcript text you summarize is sent **directly to that provider** using
  **your** key, subject to **their** privacy policy and data-retention terms.
- If you select a **cloud transcription provider**, your audio is sent to that provider.
- If you enable [Assistant access](docs/LOCAL_MEETING_MCP.md), a local MCP client
  can read titles, dates and times of selected meetings. Full transcripts with
  recording times and segment counts, and stored speaker labels, require separate
  choices per meeting. Names may also appear in titles or text. The server uses
  local pipes. Your assistant may send results to cloud models or other tools
  and keep copies under its own terms, even if you use local models in Meetily.

If Meetily detects that the previous session ended unexpectedly, it can create a
redacted crash-report ZIP at your request. The report excludes recordings, transcripts,
summaries, meeting names, the database, settings, credentials, usernames, hostnames,
and device names. It contains crash type/time, app version and backend, OS family and
major version, architecture, bucketed CPU core count, rounded memory size, and a
source-relative panic file/line location with a location fingerprint when available.
Choosing **Send Report** saves the ZIP locally and opens a public
GitHub issue. Opening GitHub sends normal request data to GitHub. The ZIP remains local
until you select it as an attachment; GitHub uploads attachments before issue submission.

Meetily can run transcription and summaries offline with the **built-in local
model**, **local Whisper/Parakeet**, and a **local Ollama** server.

## Your control

Assistant access lasts 15 minutes, one hour or four hours, including after you
quit Meetily. Anyone with the client configuration can use that permission.
Choose **Settings → Assistant access → Disable and revoke** in the same profile
to stop future reads. Remove the client configuration and clear clipboard history.
Revocation, expiry and deleting local data cannot recall copies already shared.

Delete a meeting in the app to remove its local data. Uninstalling the app and
deleting its data directory removes Meetily's local files there.

## Contact

This is an open-source project. For questions or issues, open an issue on the repository.
