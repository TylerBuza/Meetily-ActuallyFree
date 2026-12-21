# Meetily · Actually Free v0.2.26 — Windows x64

**A smoother desktop, a floating recorder you can tune, and more control over what happens after a meeting.**

## A better desktop and mini recorder

- **New Deep Night theme.** The older near-black look is back as a separate option under **Settings → General → Theme**. Midnight remains the default. Themes apply across the main window and the mini recorder.
- **Mini recorder settings.** Click the gear to turn **Always on top** off or adjust **Bar opacity** from **70% to 100%**. The buttons, timer, meters, and outline fade together with the background. Both choices are remembered, and Stop and Pause stay accessible while settings are open. The rounded frame now draws inside the window edge, keeping the bottom border visible at fractional Windows display scaling.
- **More room in smaller windows.** The dashboard, library, and Settings adapt as the window narrows. The sidebar is resizable, and the live transcript can open as an overlay when there isn’t room to dock it.
- **Smoother transcripts and search.** Live text appears in full as it arrives. Scroll back to read without being pulled to the bottom. Saved transcript links find the right turn across pages, and refreshing a summary no longer repeats a completed jump. Library filtering and editing also preserve more of your place and focus.
- **First-run language.** First-run setup detects your device language and lets you switch to English, Japanese (日本語), or Simplified Chinese (简体中文). Japanese covers setup and the recording notice; other screens may still appear in English. Your transcription and summary languages are unchanged. Simplified Chinese also covers parts of the main app.

## Recording and recovery

- **Windows meeting prompts use microphone activity.** Opening Teams or Zoom while idle no longer uses up a prompt, and an unrelated app using the microphone doesn’t block a valid match. Detection and automatic recording are opt-in; calls without an active microphone still need a manual start. [#76](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/76)
- **More reliable Stop and recovery.** Stop saves buffered transcript text even if the status check is unavailable. Background analytics no longer hold up finalization, and interrupted transcripts can be recovered even when the device check for a new recording fails.
- **Windows audio timing fix.** Corrected a reproduced timing error that could create a false gap between microphone and system tracks when a callback arrived late. The original long-recording drift report still needs confirmation on the affected hardware. [#73](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/73)
- **Imports respect your recordings folder.** If the folder is inaccessible or the copy fails, Meetily shows the destination and error. [#85](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/85)
- **Model switching and updates.** Fixed a freeze that could block the next recording after changing Whisper or Parakeet models. Local crash reports retain more detail about the last transcription stage without including meeting content. The Windows updater has clearer progress and better theme contrast.

## More control after the meeting

- **Queue retranscription.** From **Enhance transcript → Add to queue**, run, pause, resume, or cancel jobs. Live recording takes priority and queued work resumes at a safe point. Closing the window leaves jobs running in the tray; quitting discards unfinished jobs and keeps saved transcripts. [#80](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/80)
- **Speaker labels use the original audio source.** Separate microphone and system tracks help prevent stale `You + …` labels from carrying over to system-audio turns. Speaker-only reruns preserve words and timestamps. Manual labels carry forward when there’s a clear match; older or mixed recordings may remain unclassified. [#69](https://github.com/TylerBuza/Meetily-ActuallyFree/pull/69)
- **Set a default summary template.** Choose a built-in or custom default under **Settings → Summaries → Summary templates**, or override it for one meeting. The editor protects unsaved changes, and template edits leave existing summaries intact. [#20](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/20)
- **Export automatically.** Choose a folder and format in **Settings → General → Automatic export**. New recordings, imports, and qualifying edits can export the saved transcript and available summary in Markdown, PDF, Word, plain text, or JSON. This is opt-in, doesn’t bulk-export your library, and writes unencrypted files. [#72](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/72)
- **Grant read-only access to a local assistant.** In **Settings → Assistant access**, choose up to 20 meetings for a compatible MCP client. Transcript text and speaker labels require separate opt-ins. Grants expire and can be revoked; an approved client can retain or forward what it already received. [Discussion #68](https://github.com/TylerBuza/Meetily-ActuallyFree/discussions/68)

## Thanks to the contributors

- **@GNyx0** — contributed the [Simplified Chinese interface and language switching](https://github.com/TylerBuza/Meetily-ActuallyFree/pull/79).
- **@mhlas7** — contributed the [speaker-labeling approach](https://github.com/TylerBuza/Meetily-ActuallyFree/pull/69) and proposed [read-only MCP access](https://github.com/TylerBuza/Meetily-ActuallyFree/discussions/68).
- **@MartijnDeKlerk** — tested speaker labeling and reported stale combined labels after retranscription.
- **@fernandog** — requested [default summary templates](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/20) and measured [Windows audio-track drift](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/73).
- **@slappa81** — reported and retested the [Windows meeting-detection issue](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/76).
- **@bikram990** — requested [automatic transcript and summary exports](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/72).
- **@mattiaskagstrom** — proposed [pausing and queuing retranscriptions around live recording](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/80).
- **@triksm** — reported that [audio imports ignored the configured recordings folder](https://github.com/TylerBuza/Meetily-ActuallyFree/issues/85).
- **@antropos17** — suggested making it clear that approved assistants can forward meeting text.
