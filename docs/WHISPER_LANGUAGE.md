# Whisper transcription language (#84)

The pre-recording control in Settings → Transcription adapts Sebastian
(@perelin)'s [PR #82](https://github.com/TylerBuza/Meetily-ActuallyFree/pull/82).
It and the recorder dialog use `LanguageSelection`. Neither infers a language
from transcript text. Live Parakeet ignores the choice; users can still set
it for post-call Whisper or a later switch to live Whisper.

`ConfigContext` reads `primaryLanguage` independently of display and summary
language. Unset means `auto` (original language); `auto-translate` requests
English translation. Mandarin Chinese uses `zh`, English `en`. The context
owns `set_language_preference`, persists only after native acknowledgement,
and shares a pending sync with `useRecordingStart`. A storage failure rolls
native state back to the previous preference. If rollback fails too, Start
must reapply that preference before using Whisper.

Manual, tray and automatic starts read `api_get_transcript_config` alongside
the runtime check, rather than capturing the initial Parakeet placeholder
before the settings context hydrates. A rejected read ends that attempt;
an absent config defaults to Parakeet as in native `audio/transcription/engine.rs`.
Whisper startup retries a failed sync before loading the model; failure
prevents capture. Parakeet startup does not depend on this IPC.
`PostCallProcessingWorker` continues to
pass the selected language to Whisper and no language to Parakeet.

The native worker consults the preference per chunk. The UI and setter lock
through startup, recording, pause, stopping, processing and saving, even if
the recording flag clears before the last chunk. This is a frontend guard,
not a native per-session snapshot. `tests/settings/whisper-language.test.tsx`
exercises the Settings route and start hook with React test renderer, delayed
provider and language responses, storage failure, synthetic preferences
and mocked IPC, recording state and select primitives. It does not qualify
desktop interaction, real speech recognition or translation accuracy.
