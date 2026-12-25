# Meetily · Actually Free v0.2.27 — Windows x64

## Startup recovery

Some libraries created by older Windows builds failed to open in v0.2.26 because identical database migrations had different Windows line endings. On launch, v0.2.27 recognizes those exact older checksums and applies pending migrations to the existing library. A test library reproduced the startup error and reopened with its meetings, transcripts, notes, and contacts intact.

**If v0.2.26 won't open:** With Meetily closed, back up the `data` folder beside the app (or `%APPDATA%\Meetily` if it uses that location) and any separate recordings folder. Download `Meetily-ActuallyFree-0.2.27-x64-universal-setup.exe` from this release's Assets and install it over your existing copy. Start Meetily to let the repair run automatically. No manual database edits are needed.

## Downloads, post-call actions, and crash reports

- **Parakeet downloads:** v3 uses the fork's GitHub mirror first and the matching upstream source as a fallback. Compact v2 uses its own upstream source.
- **Post-recording speaker prompt:** **Keep live transcript** and Nemotron's **Auto-detect & continue** are centered, stacked, and can wrap on narrow screens. Both actions were checked with a simulated meeting.
- **Unexpected exits:** Crash reports now show more of what happened around Stop, saving the transcript, and communicating with the built-in summary helper. These diagnostics will help investigate the reported exits; their cause is still unknown. If it happens again, reopen Meetily and choose **Save ZIP** in the crash dialog.

## Thanks

- **@fernandog** for reporting the [startup error (#87)](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/87).
- **@Dianz100** for reporting the [unexpected exits (#88)](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/88).
- **@safvanatzack** for the updated Parakeet sources in [upstream PR #996](https://github.com/Zackriya-Solutions/meetily/pull/996).
