# Meetily · Actually Free v0.2.26 candidate

This is the local Windows candidate. The public Windows and macOS channels
remain on v0.2.25.

- **Desktop:** Responsive layout and a shared theme across the main window and
  compact recorder. Live turns appear in full as they arrive. Transcript deep
  links, saved playback, speaker review and transcript refresh retain their
  own navigation and scroll state.
- **Recording and imports:** Windows meeting prompts use microphone activity.
  Interrupted-transcript recovery can proceed independently of device readiness
  for a new recording. Imports use the saved recordings folder and surface
  folder and copy failures. Windows track timing fixes are included.
- **Transcripts and speakers:** Search keeps stable ordering for tied timestamps.
  The retranscription queue pauses for live capture and resumes from native
  checkpoints. Separate source tracks and saved speaker edits inform attribution;
  older, mixed and imported rows can remain unclassified. Unfinished queue jobs
  are discarded on app exit.
- **Summaries and export:** Choose a default template or manage custom templates.
  Native summary requests retain their resolved template and protect prior
  results. Automatic export is opt-in and writes unencrypted files to the chosen
  folder after committed changes; it does not bulk-export the existing library.
- **Assistant access:** Optional read-only local MCP access requires an explicit
  reviewed scope. Approved clients can forward the content they receive.
- **Interface language:** English and partial Simplified Chinese, including the
  settings touch-up at `da4faf96309ec95971dd992666916a7b0d6e77eb` for Automatic
  export, Windows Meeting Detection and Labs. Some shell, speaker and queue UI,
  runtime notifications, native menus and diagnostics remain in English.
  Interface language is separate from speech and summary languages.

Thanks to **GNyx0** for the initial Chinese interface work (#79), **mhlas7** for
the speaker-attribution work (#69), **MartijnDeKlerk** for reporting stale
speaker labels after retranscription, and **slappa81** for the Windows
meeting-detection report (#76).

Qualification for this candidate uses isolated frontend tests, a static
export and a Windows native gate including MCP. Synthetic coverage does not
verify hardware capture or model accuracy, CJK PDF rendering, accessibility
in the installed WebView, or macOS and Linux packaging. A verified installer
is a separate artifact from the source checkpoint.
