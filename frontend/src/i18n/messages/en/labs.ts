/** Messages for Labs, meeting detection, local stack, Claude CLI and About. */
const labs = {
  // Labs feature groups
  groupMeetings: 'Meetings',
  groupPlaybackTranscript: 'Playback and transcript',
  groupSpeechRecognition: 'Speech recognition',
  groupVoices: 'Voices',

  // Labs features
  meetingAutomationTitle: 'Meeting automation',
  meetingAutomationDescription:
    'On Windows, start recording when a watched app uses your microphone. A microphone test or another browser tab can also trigger recording.',
  meetingAutomationWhere:
    'Turns on meeting detection. Only recordings started this way stop and save automatically.',
  waveformScrubbingTitle: 'Waveform scrubbing',
  waveformScrubbingDescription:
    "Show the recording's waveform in the meeting player, so you can see where people talk and jump straight there. Adds 0.5× and 0.75× speeds.",
  waveformScrubbingWhere: "In the player under a meeting's transcript.",
  cleanTranscriptTitle: 'Clean transcript',
  cleanTranscriptDescription:
    'Hide hesitations and stutters ("um", "we we") in the transcript, and write new summaries from the clean text. The saved transcript stays word for word.',
  cleanTranscriptWhere: 'Switch between Clean and Verbatim in the meeting player.',
  whisperSilenceGuardTitle: 'Whisper silence guard',
  whisperSilenceGuardDescription:
    'Filter silence and background noise more strictly when Whisper transcribes, so quiet stretches do not turn into made-up lines. Very quiet speech may be skipped.',
  whisperSilenceGuardWhere: 'Applies whenever Whisper transcribes.',
  parakeetGpuTitle: 'Parakeet on the GPU',
  parakeetGpuDescription:
    "Run Parakeet's encoder on your graphics card through DirectML. Switching reloads the model; if the GPU cannot load it, Parakeet stays on the CPU.",
  parakeetGpuWhere: 'Applies to Parakeet transcription.',
  voiceProfilesTitle: 'Voice profiles',
  voiceProfilesDescription:
    "Learn a contact's voice from the meetings they spoke in. When speakers are identified in later meetings, a matching voice gets their name.",
  voiceProfilesWhere:
    "Learn, update or forget a voice on a contact's page, or add one meeting's audio from its speaker card.",
  meetingAutomationOn: 'Meeting automation is on',
  meetingAutomationOnDescription: 'Meeting detection is on too, so calls can start recordings.',
  couldNotTurnOn: 'Could not turn on {feature}',
  couldNotTurnOff: 'Could not turn off {feature}',
  voiceProfilesNeedModels: 'Voice profiles need the speaker models. ',
  downloadThemInTranscription: 'Download them in Transcription',
  sentencePeriod: '.',
  noVoicesYet: 'No voices yet. Open a contact from ',
  contactsLink: 'Contacts',
  noVoicesYetTail: ' and choose Learn voice.',
  forgetVoiceAria: "Forget {name}'s voice",
  forgotVoice: "Forgot {name}'s voice",
  couldNotForgetVoice: 'Could not forget the voice',

  // Meeting detection
  meetingDetectionTitle: 'Meeting Detection',
  meetingDetectionDescription:
    'On Windows, get a recording prompt when a watched app uses your microphone. For camera-only calls, start recording manually. On macOS and Linux, get a prompt when a watched app is open. All checks run on your device.',
  checkEvery: 'Check every',
  seconds: 'seconds',
  alsoSendNotification: 'Also send a system notification',
  ignoreApps: 'Ignore these apps (comma-separated)',
  ignoreAppsPlaceholder: 'e.g. {apps}',
  watchedApps: 'Watched apps: {apps}',
  browserDetection: 'Windows also checks for a meeting window in a browser using the microphone. To ignore browser meetings, enter {apps}.',
  startStopAutomatically: 'Start and stop recordings automatically',
  startStopAutomaticallyDescription:
    'On Windows, record detected calls and save after audio activity ends. A microphone test or another browser tab can trigger recording. You control when manually started recordings stop.',
  badgeLabs: 'Labs',
  couldNotChangeAutomation: 'Could not change meeting automation',

  // Claude Code CLI summary provider
  claudeCliDescriptionPrefix: 'For summaries, the ',
  claudeCliDescriptionSuffix:
    ' command on this computer can send meeting content to Claude. The CLI handles sign-in and normally uses your Claude subscription. Meetily does not store an API key for this provider.',
  claudeLookingForCli: 'Looking for the Claude Code CLI…',
  claudeFound: 'Found {version}',
  claudeFoundNoVersion: 'Found Claude Code CLI',
  claudeSignedIn: 'Signed in',
  claudeSignedInAs: ' as {email}',
  claudePlan: ' · {plan} plan',
  claudeOrg: ' · {org}',
  claudeNotSignedInRun: 'Not signed in. Run ',
  claudeNotSignedInTail: ' in a terminal, then re-check.',
  claudeInstall: 'Install Claude Code',
  claudeApiKeySet:
    " is set in this app's environment. The CLI prefers that key over your subscription, so summaries would be billed per token. Unset it to use the subscription.",
  claudeCliPathLabel: 'CLI path (optional)',
  claudeCliPathPlaceholder: 'Leave empty to find claude automatically',
  claudeOnlyNeededWhen: 'Only needed when ',
  claudeInstalledSomewhereUnusual: ' is installed somewhere unusual.',
  claudeChecking: 'Checking…',
  claudeRecheck: 'Re-check',
  claudeTesting: 'Testing…',
  claudeTestCall: 'Test summary call',
  claudeTestCallTitle: 'Ask the CLI for a one-word response. This uses your subscription or incurs API charges.',

  // About
  aboutVersionLine: 'Version {version} · Local-first meeting assistant',
  aboutParagraph:
    'This free, open fork of Meetily can record, transcribe and summarize meetings on your device. Optional cloud providers receive audio or text. Even with local models, assistants can send approved content to other services.',
  aboutOnDevice: 'On-device',
  aboutOnDeviceDescription: 'Local transcription & summaries',
  aboutSharing: 'Sharing controls',
  aboutSharingDescription: 'You choose which meetings and fields assistants can read.',
  aboutActuallyFree: 'Actually free',
  aboutActuallyFreeDescription: 'Every feature, no paywall',
  aboutLinks: 'Links',
  aboutSourceCode: 'Source code on GitHub',
  aboutPrivacyPolicy: 'Privacy policy',
  aboutBuiltOnThe: 'Built on the ',
  aboutOpenSourceProject: 'open-source Meetily project',
  aboutMitLicensed: ' · MIT licensed',
  aboutForkBy: 'Meetily - Actually Free fork by Tyler Buza',
} as const

export default labs
