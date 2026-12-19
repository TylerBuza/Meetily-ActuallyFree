import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';

const noop = () => {};
const childrenOnly = ({ children }: any) => <>{children}</>;
type Listener = (event: { payload: any }) => void;
const events = new Map<string, Set<Listener>>();
const session = new Map<string, string>();
const starts: any[] = [];
const capturedScopes: string[][] = [];
const changes: string[] = [];
const error = mock(noop);
const message = mock(noop);
const discard = mock(async (_folderPath: string) => {});
const discardRecording = mock((_id?: string) => {});
const reconcile = mock(async (_completion: unknown) => {});
const canCompleteRecording = (id: string) => id !== 'wrong-take';
const flush = mock(noop);
const markedSaved = mock(noop);
const statusRead = mock(async () => { throw new Error('fixture status IPC rejected'); });
const saves: string[] = [];
const savedText: string[][] = [];
const transcriptsRef = { current: [] as { text: string; audio_start_time: number; audio_end_time: number }[] };
const meetingsToday = mock(async () => 0);
const completed = mock(async (_id: string, _metrics: unknown) => {});
const pageView = mock(async () => {});
let meetingSaveReady: Promise<void> | undefined;
const scanForRecovery = mock(async () => {});
const devices = { micDevice: null as string | null, systemDevice: null as string | null };
let failStart = false;
let rejectModel = false;
let dropStartEvent = false;
let startResponse: Promise<void> | undefined;
let runtimeReady: Promise<void> | undefined;
let modelReady: Promise<boolean>;
let initialState: Promise<{ is_recording: boolean }>;
let saveReady: Promise<void>;
let prefs: any;
const fixtureApp = { id: 'fixture', executable: 'fixture.exe', name: 'Fixture' };
const validationError = {
  error: 'Model validation failed',
  actionable: false,
  userMessage: 'Recording cannot start: Transcription model is still downloading. Please wait for the download to complete.',
};
const router = { push: mock((_href: string) => {}) };
let trayRequest = false;
let trayResponse: Promise<void> | undefined;
let stopCalls = 0;
mock.module('next/navigation', () => ({ useRouter: () => router, usePathname: () => window.location.pathname }));
function emit(name: string, payload: any = {}) {
  // The page, modal hook and post-processing provider can share an event.
  for (const listener of [...events.get(name) ?? []]) listener({ payload });
}
function nativeStop(folder = 'fixture-folder') {
  const metadata = { folder_path: folder, meeting_name: 'fixture' };
  emit('recording-stopped', metadata);
  emit('recording-stop-complete', { ...metadata, call_api: true });
}
mock.module('@tauri-apps/api/event', () => ({
  listen: async (name: string, fn: Listener) => {
    if (!events.has(name)) events.set(name, new Set());
    events.get(name)!.add(fn);
    return () => events.get(name)?.delete(fn);
  },
}));
mock.module('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args: any) => {
    switch (command) {
      case 'take_tray_recording_start': {
        const requested = trayRequest;
        trayRequest = false;
        await trayResponse;
        return requested;
      }
      case 'get_database_directory': return 'fixture';
      case 'stop_recording':
        stopCalls++;
        nativeStop();
        return true;
      case 'discard_recording_folder': return discard(args.folderPath);
      case 'api_get_meetings': return [];
      case 'get_transcription_status': return statusRead();
      case 'api_save_transcript':
        saves.push(args.folderPath);
        savedText.push(args.transcripts.map((t: { text: string }) => t.text));
        await meetingSaveReady;
        return { meeting_id: `saved-${args.folderPath}` };
      case 'get_recording_state': {
        // Hold subsequent polls: the first live render must come from Start.
        const snapshot = initialState;
        initialState = new Promise(() => {});
        return snapshot;
      }
      case 'get_audio_devices': return [];
      case 'get_recording_preferences': return { ...prefs };
      case 'get_recordable_apps': return [];
      case 'set_recording_preferences':
        await saveReady;
        prefs = args.preferences;
        return;
      case 'check_transcription_runtime': return runtimeReady;
      case 'parakeet_has_available_models': return modelReady;
      case 'parakeet_get_available_models': return [];
      case 'parakeet_is_model_loaded': return true;
      case 'start_recording_with_devices_and_meeting':
        starts.push(args);
        if (rejectModel) {
          emit('transcription-error', validationError);
          return Promise.reject(validationError.error);
        }
        if (failStart) throw new Error('Could not read recording preferences');
        capturedScopes.push(prefs.per_app_recording_enabled
          ? prefs.per_app_targets.map((t: typeof fixtureApp) => t.executable)
          : ['all']);
        if (!dropStartEvent) emit('recording-started', {
          is_microphone_muted: args.initialMutes?.microphone ?? false,
          is_system_audio_muted: args.initialMutes?.system ?? false,
        });
        return startResponse;
      case 'set_microphone_muted':
      case 'set_system_audio_muted':
        changes.push(`${command}:${args.muted}`);
        emit(command === 'set_microphone_muted' ? 'microphone-mute-changed' : 'system-audio-mute-changed', args);
        return args.muted;
    }
  },
}));
mock.module('sonner', () => ({ toast: Object.assign(() => {}, { error, message }) }));
mock.module('framer-motion', () => ({ AnimatePresence: childrenOnly, motion: { div: childrenOnly } }));
mock.module('@tauri-apps/plugin-store', () => ({ Store: { load: async () => ({ get: noop }) } }));
mock.module('@/contexts/PostCallJobsContext', () => ({ PostCallJobsProvider: childrenOnly }));
mock.module('@/components/Sidebar/RetranscriptionQueue', () => ({ RetranscriptionQueue: () => null }));
mock.module('@/contexts/ImportDialogContext', () => ({ useImportDialog: () => ({}) }));
mock.module('@/contexts/WorkspaceContext', () => ({ useWorkspace: () => ({ groups: [], groupById: noop }) }));
mock.module('@/lib/workspace-api', () => ({ announceChange: noop, onWorkspaceChange: () => noop, saveMeetingNotes: noop }));
mock.module('@/lib/summary-language-preferences', () => ({
  applyPinnedSummaryLanguageToMeeting: async () => true, detectAndCacheSummaryLanguage: noop,
}));
mock.module('@/hooks/usePermissionCheck', () => ({ usePermissionCheck: () => ({ hasMicrophone: true }) }));
mock.module('@/hooks/useTranscriptRecovery', () => ({
  useTranscriptRecovery: () => ({ recoverableMeetings: [], checkForRecoverableTranscripts: scanForRecovery }),
}));
mock.module('@/services/indexedDBService', () => ({ indexedDBService: { deleteOldMeetings: noop, deleteSavedMeetings: noop } }));
mock.module('@/app/_components/SettingsModal', () => ({ SettingsModals: noop }));
mock.module('@/components/TranscriptRecovery', () => ({ TranscriptRecovery: noop }));
mock.module('@/components/PostCallHandoffCard', () => ({ PostCallHandoffCard: noop }));
mock.module('@/components/home/HomeDashboard', () => ({ HomeDashboard: () => <div>Ready dashboard</div> }));
mock.module('@/components/recording/LiveSession', () => ({ LiveSession: () => <div>Live session</div> }));
mock.module('@/components/About', () => ({ About: noop }));
mock.module('@/components/meetings/ExportMeetingsDialog', () => ({ ExportMeetingsDialog: noop }));
mock.module('@/components/ui/confirm-dialog', () => ({ ConfirmDialog: noop }));
mock.module('@/components/ui/dialog', () => ({
  Dialog: noop, DialogTitle: noop, DialogTrigger: noop, DialogContent: noop,
}));
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: noop, DropdownMenuContent: noop, DropdownMenuItem: noop, DropdownMenuLabel: noop,
  DropdownMenuRadioGroup: noop, DropdownMenuRadioItem: noop, DropdownMenuSeparator: noop,
  DropdownMenuSub: noop, DropdownMenuSubContent: noop, DropdownMenuSubTrigger: noop, DropdownMenuTrigger: noop,
}));
mock.module('@/components/ui/combobox', () => ({ Combobox: noop }));
mock.module('@/components/groups/GroupEditor', () => ({ openGroupEditor: noop }));
mock.module('@/lib/meeting-actions', () => ({ deleteMeetings: noop, moveMeetingsToGroup: noop, renameMeeting: noop }));
mock.module('@/contexts/ConfigContext', () => ({ useConfig: () => ({ selectedDevices: devices, retireDeviceSwitches: noop }) }));
mock.module('@/services/configService', () => ({ configService: { getTranscriptConfig: async () => null } }));
mock.module('@/contexts/TranscriptContext', () => ({ useTranscripts: () => ({
  clearTranscripts: noop, setMeetingTitle: noop, transcriptsRef, flushBuffer: flush, markMeetingAsSaved: markedSaved,
  discardRecording, reconcileStoppedRecording: reconcile, canCompleteRecording,
}) }));
mock.module('@/lib/live-session', () => ({
  automaticTitle: (_at: Date, group: string | undefined) => group || 'fixture', beginLiveSession: noop, endLiveSession: noop,
  finalLiveTitle: () => 'fixture', readLiveNotes: noop, writeLiveTitle: noop,
}));
mock.module('@/lib/analytics', () => ({ default: {
  trackButtonClick: noop, trackPageView: pageView, trackBackendConnection: noop, trackTranscriptionError: noop,
  trackTranscriptionSuccess: noop, getMeetingsCountToday: meetingsToday, trackMeetingCompleted: completed, updateMeetingCount: noop,
} }));
mock.module('@/hooks/usePendingGroup', () => ({ usePendingGroup: () => [null, noop] }));
mock.module('@/hooks/usePlatform', () => ({ usePlatform: () => 'windows' }));
mock.module('@/components/recording/AppAudioSource', () => ({ AppAudioSource: noop, useAppAudioSupported: () => false }));
mock.module('@/components/groups/GroupBits', () => ({ GroupPicker: noop, GroupDot: noop, createGroupFromPicker: noop, groupOptions: noop }));
mock.module('@/components/DeviceSelection', () => ({ AudioDeviceCard: () => null }));
mock.module('@/components/LiveAudioVisualizer', () => ({ LiveAudioVisualizer: () => null }));
mock.module('@/components/ui/tooltip', () => ({
  Tooltip: childrenOnly, TooltipTrigger: childrenOnly, TooltipContent: () => null, Hint: childrenOnly,
}));
mock.module('@/components/ui/popover', () => ({
  Popover: childrenOnly, PopoverTrigger: childrenOnly, PopoverContent: () => null,
}));

const { default: Recorder } = await import('../../src/app/page');
const { default: Sidebar } = await import('../../src/components/Sidebar');
const { SidebarProvider } = await import('../../src/components/Sidebar/SidebarProvider');
const { RecordingPostProcessingProvider } = await import('../../src/contexts/RecordingPostProcessingProvider');
const { TrayRecordingStart } = await import('../../src/components/recording/TrayRecordingStart');
const { RecordingStateProvider, RecordingStatus, useRecordingState } = await import('../../src/contexts/RecordingStateContext');
const { useAppAudio } = await import('../../src/hooks/useAppAudio');
const { patchRecordingPreferences } = await import('../../src/lib/recording-preferences');
const { automatedRecording, endAutomatedRecording } = await import('../../src/lib/meeting-automation');
const { listenForMeetings } = await import('../../src/lib/meeting-detection');
const { defaultLabsPreferences, saveLabsPreferences } = await import('../../src/lib/labs');
const { START_RECORDING_EVENT, launchRecording, prepareRecordingLaunch } = await import('../../src/lib/recording-launch');
let choice: ReturnType<typeof useAppAudio>;
let state: ReturnType<typeof useRecordingState>;
function Picker() {
  choice = useAppAudio();
  return null;
}
function ObserveState() {
  state = useRecordingState();
  return null;
}
let root: ReactTestRenderer;
const shell = (recorder: boolean, picker = false, startAllowed = true) => (
  <RecordingStateProvider startAllowed={startAllowed} recoveryAllowed>
    <SidebarProvider>
      <RecordingPostProcessingProvider>
        <ObserveState />
        <Sidebar />
        {picker && <Picker />}
        {recorder && <Recorder />}
        {startAllowed && <TrayRecordingStart navigate={router.push} />}
      </RecordingPostProcessingProvider>
    </SidebarProvider>
  </RecordingStateProvider>
);
async function mount() {
  await act(async () => { root = create(shell(true)); });
}
const button = (label: string) => root.root.findByProps({ 'aria-label': label }).props;
const click = (label: string) => act(async () => { button(label).onClick(); });
const directStart = () => act(async () => launchRecording(router.push));
const autoStart = (signal = new AbortController().signal) => act(async () => {
  launchRecording(router.push, { call, signal });
});
const arrive = (href: string) => act(async () => {
  window.location.href = new URL(href, window.location.href).href;
  root.update(shell(window.location.pathname === '/'));
});
const nextRoute = () => router.push.mock.calls.at(-1)![0];
// Drain the real stop hook's late-transcript, buffer and navigation waits
// without sleeping or inventing any status transitions in the fixture.
async function drainStop(run: () => void, hold?: (resume: () => void) => void, holdMs = 350) {
  const timeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    if (ms === holdMs && hold) {
      hold(fn);
      return 0;
    }
    if ([4000, 500, 350].includes(ms)) {
      queueMicrotask(fn);
      return 0;
    }
    return timeout(fn, ms);
  }) as unknown as typeof setTimeout;
  try {
    await act(async () => run());
  } finally {
    globalThis.setTimeout = timeout;
  }
}
const trayStart = () => act(async () => {
  trayRequest = true;
  emit('request-recording-start');
});
const call = { app: 'Fixture', process: 'fixture.exe' };
function listenWithAutomation() {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
  saveLabsPreferences({ ...defaultLabsPreferences, meetingAutomation: true });
  const dispose = listenForMeetings(router.push);
  return () => {
    dispose();
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  };
}
beforeEach(() => {
  setSystemTime(new Date('2026-12-15T15:00:00Z'));
  Object.defineProperty(globalThis, 'window', { configurable: true,
    value: Object.assign(new EventTarget(), { innerWidth: 1280, location: new URL('http://fixture.test/') }) });
  Object.assign(globalThis, {
    document: { documentElement: { style: { setProperty: noop, removeProperty: noop } } },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => session.get(key) ?? null, removeItem: (key: string) => session.delete(key),
    setItem: (key: string, value: string) => session.set(key, value),
  } });
  session.clear();
  events.clear();
  starts.length = changes.length = capturedScopes.length = saves.length = 0;
  prefs = { per_app_recording_enabled: false, per_app_targets: [] };
  saveReady = Promise.resolve();
  error.mockClear();
  message.mockClear();
  flush.mockClear();
  markedSaved.mockClear();
  scanForRecovery.mockClear();
  statusRead.mockClear();
  savedText.length = 0;
  transcriptsRef.current = [];
  meetingSaveReady = undefined;
  meetingsToday.mockClear();
  completed.mockClear();
  pageView.mockClear();
  discard.mockClear();
  discardRecording.mockClear();
  reconcile.mockClear();
  failStart = false;
  rejectModel = false;
  dropStartEvent = false;
  startResponse = runtimeReady = undefined;
  trayRequest = false;
  trayResponse = undefined;
  stopCalls = 0;
  router.push.mockClear();
  devices.micDevice = devices.systemDevice = null;
  modelReady = Promise.resolve(true);
  initialState = Promise.resolve({ is_recording: false });
});
afterEach(() => {
  act(() => root?.unmount());
  setSystemTime();
});

test('record button sends idle microphone mute with selected devices; live changes are independent', async () => {
  devices.micDevice = 'Fixture (input)';
  devices.systemDevice = 'Headphones (output)';
  await mount();
  await click('Mute microphone');
  await click('Start recording');
  expect(starts).toEqual([{
    micDeviceName: devices.micDevice, systemDeviceName: devices.systemDevice, meetingName: 'fixture',
    initialMutes: { microphone: true, system: false },
  }]);
  expect(changes).toEqual([]);
  expect(button('Unmute microphone')['aria-pressed']).toBe(true);
  await click('Mute output');
  await click('Unmute microphone');
  expect(changes).toEqual(['set_system_audio_muted:true', 'set_microphone_muted:false']);
  expect(button('Unmute output')['aria-pressed']).toBe(true);
  setSystemTime(Date.now() + 3000);
  await click('Stop recording');
  expect(discard).toHaveBeenCalledWith('fixture-folder');
  expect(state.status).toBe(RecordingStatus.IDLE);
  await click('Start recording');
  expect(starts.map(s => s.initialMutes)).toEqual([
    { microphone: true, system: false }, { microphone: false, system: false },
  ]);
});

test('a short discard returns to the dashboard and allows same-page tray retry', async () => {
  await mount();
  await click('Start recording');
  setSystemTime(Date.now() + 3000);
  await act(async () => nativeStop());
  expect(discard).toHaveBeenCalledTimes(1);
  expect(message).toHaveBeenCalledTimes(1);
  expect(router.push).not.toHaveBeenCalled();
  expect(state.status).toBe(RecordingStatus.IDLE);
  const dashboard = JSON.stringify(root.toJSON()).includes('Ready dashboard');
  await trayStart();
  expect({ dashboard, attempts: starts.length }).toEqual({ dashboard: true, attempts: 2 });
  expect(state.isRecording).toBe(true);
});

test('Stop reconciles the exact native take before its SQLite snapshot, including after missed Start', async () => {
  await mount();
  dropStartEvent = true;
  await click('Start recording');
  await click('Mute microphone');
  await act(async () => emit('recording-started', {
    recording_id: 'one', is_microphone_muted: false, is_system_audio_muted: false,
  }));
  expect(state.recordingId).toBe('one');
  expect(state.isMicrophoneMuted).toBe(true);
  await act(async () => emit('recording-stop-complete', {
    call_api: true, recording_id: 'wrong-take', folder_path: 'other', transcript_count: 0,
  }));
  expect(session.has('last_recording_folder_path')).toBe(false);
  expect(discardRecording).not.toHaveBeenCalled();
  expect(session.has('recording_started_at')).toBe(true);
  setSystemTime(Date.now() + 20_000);
  const completion = { recording_id: 'one', call_api: true, transcript_count: 1 };
  reconcile.mockImplementationOnce(async () => {
    await Promise.resolve();
    transcriptsRef.current.push({ text: 'from native history', audio_start_time: 0, audio_end_time: 2 });
  });
  await drainStop(() => {
    emit('recording-stopped', completion);
    emit('recording-stop-complete', completion);
  });
  expect(reconcile).toHaveBeenCalledWith(completion);
  expect(markedSaved).toHaveBeenCalledWith('one');
  expect(savedText).toEqual([['from native history']]);
  expect(state.recordingId).toBeNull();
  await act(async () => {
    emit('recording-started', { recording_id: 'one' });
    emit('recording-stopped', completion);
    emit('recording-stop-complete', completion);
  });
  expect(state.canStart).toBe(true);
  expect(reconcile).toHaveBeenCalledTimes(1);
  await click('Start recording');
  await act(async () => emit('recording-started', { recording_id: 'two' }));
  await act(async () => emit('recording-stopped', { recording_id: 'one' }));
  expect(state.recordingId).toBe('two');
  expect(state.isRecording).toBe(true);
  setSystemTime(Date.now() + 1000);
  await drainStop(() => {
    emit('recording-stopped', { recording_id: 'two' });
    emit('recording-stop-complete', { ...completion, recording_id: 'two' });
  });
  expect(discardRecording).toHaveBeenCalledWith('two');
  expect(savedText).toHaveLength(1);
});

test('cleanup of a discarded take cannot swallow a fast retry and its Stop', async () => {
  await mount();
  let release!: () => void;
  discard.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  await click('Start recording');
  setSystemTime(Date.now() + 3000);
  await act(async () => nativeStop('first'));
  await trayStart();
  setSystemTime(Date.now() + 2000);
  await act(async () => nativeStop('second'));
  await act(async () => release());
  expect(discard.mock.calls).toEqual([['first'], ['second']]);
  expect(state.status).toBe(RecordingStatus.IDLE);
});

test('leaving during a delayed preflight cancels it, even on returning to the recorder', async () => {
  await mount();
  let release!: () => void;
  modelReady = new Promise(resolve => { release = () => resolve(true); });
  await trayStart();
  expect(state.status).toBe(RecordingStatus.STARTING);
  await arrive('/settings');
  await arrive('/');
  await act(async () => release());
  expect(starts).toHaveLength(0);
  expect(button('Start recording').disabled).toBe(false);
  await click('Start recording');
  expect(starts).toHaveLength(1);
});

test('an abandoned runtime check cannot report failure over a successful retry', async () => {
  await mount();
  let reject!: (error: Error) => void;
  runtimeReady = new Promise((_, fail) => { reject = fail; });
  await autoStart();
  await click('New recording');
  runtimeReady = undefined;
  await click('Start recording');
  await act(async () => reject(new Error('previous runtime check')));
  expect(error).not.toHaveBeenCalled();
  expect(state.status).toBe(RecordingStatus.RECORDING);
  expect(automatedRecording()).toBeNull();
});

test('a native Start reply delayed past Stop cannot recreate the session or its automated owner', async () => {
  await mount();
  let release!: () => void;
  startResponse = new Promise(resolve => { release = resolve; });
  await autoStart();
  expect(state.isRecording).toBe(true);
  expect(automatedRecording()).toEqual(call);
  setSystemTime(Date.now() + 2000);
  await drainStop(() => nativeStop());
  expect(discard).toHaveBeenCalledTimes(1);
  expect(automatedRecording()).toBeNull();
  expect(session.has('recording_started_at')).toBe(false);
  expect(state.status).toBe(RecordingStatus.IDLE);
  startResponse = undefined;
  await trayStart();
  const secondStart = session.get('recording_started_at');
  setSystemTime(Date.now() + 1000);
  await act(async () => release());
  expect(starts).toHaveLength(2);
  expect(automatedRecording()).toBeNull();
  expect(session.get('recording_started_at')).toBe(secondStart);
  expect(state.status).toBe(RecordingStatus.RECORDING);
});

test('native success still presents a live, stoppable recorder if the started event failed', async () => {
  await mount();
  dropStartEvent = true;
  await click('Mute output');
  await click('Start recording');
  expect(state.status).toBe(RecordingStatus.RECORDING);
  expect(button('Stop recording').disabled).toBe(false);
  expect(button('Unmute output')['aria-pressed']).toBe(true);
  setSystemTime(Date.now() + 2000);
  await click('Stop recording');
  expect(discard).toHaveBeenCalledTimes(1);
});

test('a started event trailing command success cannot undo a subsequent live mute', async () => {
  await mount();
  dropStartEvent = true;
  await trayStart();
  await click('Mute output');
  await act(async () => emit('recording-started', { is_microphone_muted: false, is_system_audio_muted: false }));
  expect(state.isSystemAudioMuted).toBe(true);
});

test('a mount read recovering a live native session invalidates a concurrent Start preflight', async () => {
  let recoverLive!: () => void;
  initialState = new Promise(resolve => { recoverLive = () => resolve({ is_recording: true }); });
  let ready!: () => void;
  modelReady = new Promise(resolve => { ready = () => resolve(true); });
  await mount();
  await directStart();
  await act(async () => recoverLive());
  await act(async () => ready());
  expect(starts).toHaveLength(0);
  expect(button('Stop recording').disabled).toBe(false);
});

test('pending devices allow manual Stop of a restored session, then transcript recovery but no new Start', async () => {
  initialState = Promise.resolve({ is_recording: true });
  session.set('recording_started_at', String(Date.now() - 2000));
  await act(async () => { root = create(shell(true, false, false)); });
  expect(button('Stop recording').disabled).toBe(false);
  expect(state.canRecoverTranscripts).toBe(false);
  await click('Stop recording');
  expect(stopCalls).toBe(1);
  expect(state.status).toBe(RecordingStatus.IDLE);
  expect(state.canRecoverTranscripts).toBe(true);
  expect(button('Start recording').disabled).toBe(true);
  await directStart();
  await act(async () => root.update(shell(true)));
  expect(starts).toHaveLength(0);
  expect(button('Start recording').disabled).toBe(false);
  await click('Start recording');
  expect(starts).toHaveLength(1);
  expect(automatedRecording()).toBeNull();
});

test('transcript recovery waits through Stop and final drain even when Start stays disabled', async () => {
  initialState = Promise.resolve({ is_recording: true });
  session.set('recording_started_at', String(Date.now() - 20_000));
  await act(async () => { root = create(shell(true, false, false)); });
  // The real recovery hook separately verifies native idle on a cold mount.
  scanForRecovery.mockClear();
  await act(async () => emit('recording-stopped'));
  expect(state.isRecording).toBe(false);
  expect(state.status).toBe(RecordingStatus.STOPPING);
  expect(state.canRecoverTranscripts).toBe(false);
  let resume!: () => void;
  await drainStop(() => emit('recording-stop-complete', { call_api: true }), fn => { resume = fn; }, 4000);
  expect(state.status).toBe(RecordingStatus.PROCESSING_TRANSCRIPTS);
  expect(state.canRecoverTranscripts).toBe(false);
  expect(scanForRecovery).not.toHaveBeenCalled();
  await drainStop(resume);
  expect(state.status).toBe(RecordingStatus.IDLE);
  expect(state.canStart).toBe(false);
  expect(state.canRecoverTranscripts).toBe(true);
  expect(scanForRecovery).toHaveBeenCalledTimes(1);
});

test('an active or paused snapshot vetoes recovery and Start even if the lifecycle still reads idle', async () => {
  initialState = Promise.resolve({ is_recording: false, is_active: true });
  await mount();
  expect(state.status).toBe(RecordingStatus.IDLE);
  expect(state.canRecoverTranscripts).toBe(false);
  expect(state.claimStart()).toBeNull();
  await act(async () => emit('recording-paused'));
  expect(state.isActive).toBe(false);
  expect(state.canRecoverTranscripts).toBe(false);
  expect(state.claimStart()).toBeNull();
});

test('a rejected native model preflight cannot run a delayed Stop over the retry', async () => {
  await mount();
  rejectModel = true;
  await click('Start recording');
  expect(error).toHaveBeenCalledWith('', { description: validationError.userMessage, duration: 5000 });
  expect(state.status).toBe(RecordingStatus.ERROR);
  expect(state.canRecoverTranscripts).toBe(true);
  rejectModel = false;
  await trayStart();
  expect(state.status).toBe(RecordingStatus.RECORDING);
  await drainStop(() => {
    // Tauri may deliver a validation toast even later than its IPC rejection.
    emit('transcription-error', validationError);
  });
  expect({ status: state.status, flushed: flush.mock.calls.length }).toEqual({
    status: RecordingStatus.RECORDING, flushed: 0,
  });
  expect(starts).toHaveLength(2);
});

test('UI Stop saves the flushed tail once even when status IPC is unavailable', async () => {
  await mount();
  await click('Start recording');
  setSystemTime(Date.now() + 20_000);
  flush.mockImplementationOnce(() => {
    transcriptsRef.current.push({ text: 'last line', audio_start_time: 17, audio_end_time: 19 });
  });
  await drainStop(() => button('Stop recording').onClick());
  expect(stopCalls).toBe(1);
  expect({ saves, status: state.status, canStart: state.canStart }).toEqual({
    saves: ['fixture-folder'], status: RecordingStatus.IDLE, canStart: true,
  });
  expect(savedText).toEqual([['last line']]);
  expect(markedSaved).toHaveBeenCalledTimes(1);
  expect(statusRead).not.toHaveBeenCalled();
  expect(events.has('transcription-complete')).toBe(false);
  expect(nextRoute()).toBe('/meeting-details?id=saved-fixture-folder&source=recording');
});

test('a no-save stop leaves recovery unmarked and does not insert a meeting', async () => {
  await mount();
  await click('Start recording');
  setSystemTime(Date.now() + 20_000);
  session.set('indexeddb_current_meeting_id', 'pending');
  await drainStop(() => {
    emit('recording-stopped');
    emit('recording-stop-complete', { call_api: false });
  });
  expect(saves).toEqual([]);
  expect(markedSaved).not.toHaveBeenCalled();
  expect(session.get('indexeddb_current_meeting_id')).toBe('pending');
  expect(router.push).not.toHaveBeenCalled();
});

test('reported native chunk loss warns without discarding the available transcript', async () => {
  await mount();
  await click('Start recording');
  setSystemTime(Date.now() + 20_000);
  transcriptsRef.current = [{ text: 'available', audio_start_time: 0, audio_end_time: 5 }];
  await drainStop(() => {
    emit('transcript-chunk-loss-detected', { chunks_queued: 2, chunks_completed: 1, chunks_lost: 1 });
    nativeStop();
  });
  expect(error).toHaveBeenCalledWith('The transcript may be incomplete', {
    description: 'Some speech could not be processed. Review the recording if audio is available.',
    duration: 10000,
  });
  expect(savedText).toEqual([['available']]);
});

test('native fatal Stop still reports the error and finalizes exactly once', async () => {
  await mount();
  await trayStart();
  setSystemTime(Date.now() + 15_000);
  await drainStop(() => {
    emit('recording-error', 'fixture capture failed');
    nativeStop();
  });
  expect(error).toHaveBeenCalledWith('fixture capture failed', { duration: 10000 });
  expect(flush).toHaveBeenCalledTimes(1);
  expect(saves).toEqual(['fixture-folder']);
  expect(nextRoute()).toBe('/meeting-details?id=saved-fixture-folder&source=recording');
});

for (const reject of [false, true]) {
  test(`second Stop saves while first analytics is pending, then ${reject ? 'rejects' : 'resolves'}`, async () => {
    await mount();
    let settle!: () => void;
    meetingsToday.mockImplementationOnce(() => new Promise<number>((resolve, fail) => {
      settle = () => reject ? fail(new Error('fixture analytics')) : resolve(3);
    }));
    await click('Start recording');
    setSystemTime(Date.now() + 20_000);
    transcriptsRef.current = [{ text: 'first take', audio_start_time: 0, audio_end_time: 15 }];
    let commit!: () => void;
    meetingSaveReady = new Promise(resolve => { commit = resolve; });
    await drainStop(() => nativeStop('one'));
    expect(state.status).toBe(RecordingStatus.SAVING);
    expect(state.canStart).toBe(false);
    expect(state.canRecoverTranscripts).toBe(false);
    expect(meetingsToday).not.toHaveBeenCalled();
    let navigate!: () => void;
    await drainStop(commit, fn => { navigate = fn; });
    expect(state.status).toBe(RecordingStatus.COMPLETED);
    expect(state.canStart).toBe(false);
    expect(state.canRecoverTranscripts).toBe(false);
    if (reject) pageView.mockRejectedValueOnce(new Error('fixture page view'));
    // Without a folder key only the in-progress guard can reject this replay.
    await act(async () => emit('recording-stop-complete', { call_api: true }));
    expect(state.status).toBe(RecordingStatus.COMPLETED);
    await act(async () => navigate());
    expect(state.canStart).toBe(true);
    expect(state.canRecoverTranscripts).toBe(true);
    expect(meetingsToday).toHaveBeenCalledTimes(1);
    await arrive(nextRoute());
    await arrive('/');
    await click('Start recording');
    expect(starts).toHaveLength(2);
    setSystemTime(Date.now() + 20_000);
    transcriptsRef.current = [{ text: 'second', audio_start_time: 0, audio_end_time: 12 }];
    await act(async () => emit('recording-stop-complete', { folder_path: 'one', call_api: true }));
    expect(state.status).toBe(RecordingStatus.RECORDING);
    expect(session.has('last_recording_folder_path')).toBe(false);
    await drainStop(() => {
      nativeStop('two');
      emit('recording-stop-complete', { folder_path: 'two', call_api: true });
    });
    const beforeRelease = { status: state.status, canStart: state.canStart, saves: [...saves] };
    await act(async () => settle());
    const expected = { status: RecordingStatus.IDLE, canStart: true, saves: ['one', 'two'] };
    expect([beforeRelease, { status: state.status, canStart: state.canStart, saves }]).toEqual([expected, expected]);
    expect(nextRoute()).toBe('/meeting-details?id=saved-two&source=recording');
    expect(flush).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();
    const first: [string, unknown] = ['saved-one', { duration_seconds: 15, transcript_segments: 1, transcript_word_count: 2,
      words_per_minute: 8, meetings_today: 3 }];
    const second: [string, unknown] = ['saved-two', { duration_seconds: 12, transcript_segments: 1, transcript_word_count: 1,
      words_per_minute: 5, meetings_today: 0 }];
    expect(completed.mock.calls).toEqual(reject ? [second] : [first, second]);
  });
}

test('a stalled analytics store retains at most one waiting completion without limiting saves', async () => {
  await mount();
  let release!: () => void;
  meetingsToday.mockImplementationOnce(() => new Promise<number>(resolve => { release = () => resolve(0); }));
  for (const folder of ['a', 'b', 'c']) {
    await click('Start recording');
    setSystemTime(Date.now() + 20_000);
    await drainStop(() => nativeStop(folder));
    expect(state.canStart).toBe(true);
  }
  expect(saves).toEqual(['a', 'b', 'c']);
  expect(meetingsToday).toHaveBeenCalledTimes(1);
  await act(async () => release());
  expect(completed.mock.calls.map(([id]) => id)).toEqual(['saved-a', 'saved-b']);
});

test('tray start locks both idle lanes during model load and preserves output mute from the start event', async () => {
  await mount();
  await click('Mute output');
  let ready!: () => void;
  modelReady = new Promise(resolve => { ready = () => resolve(true); });
  await trayStart();
  expect(button('Mute microphone').disabled).toBe(true);
  expect(button('Unmute output').disabled).toBe(true);
  await trayStart();
  await act(async () => ready());
  expect(starts[0].initialMutes).toEqual({ microphone: false, system: true });
  expect(changes).toEqual([]);
  expect(button('Unmute output')['aria-pressed']).toBe(true);
  expect(button('Mute microphone')['aria-pressed']).toBe(false);
  await trayStart();
  expect(starts).toHaveLength(1);
  expect(stopCalls).toBe(0);
  expect(router.push).not.toHaveBeenCalled();
  expect(session.has('autoStartRecording')).toBe(false);
});

test('the main shell drains a startup tray click on /groups, routes once and consumes it once', async () => {
  window.location.pathname = '/groups';
  trayRequest = true;
  await act(async () => { root = create(shell(false)); });
  await act(async () => emit('request-recording-start'));
  expect(router.push).toHaveBeenCalledTimes(1);
  expect(starts).toHaveLength(0);
  expect(session.has('autoStartRecording')).toBe(false);
  await arrive(nextRoute());
  expect(starts.map(start => start.initialMutes)).toEqual([{ microphone: false, system: false }]);
  setSystemTime(Date.now() + 2000);
  await act(async () => nativeStop());
  await act(async () => root.update(shell(false)));
  await act(async () => root.update(shell(true)));
  expect(starts).toHaveLength(1);
});

test('tray Start while the recorder page is loading waits for its listener without reloading /', async () => {
  await act(async () => { root = create(shell(false)); });
  await trayStart();
  expect(router.push).not.toHaveBeenCalled();
  expect(starts).toHaveLength(0);
  await act(async () => root.update(shell(true)));
  expect(starts).toHaveLength(1);
});

test('navigating elsewhere cancels an unconsumed tray handoff before a later visit to /', async () => {
  window.location.pathname = '/meetings';
  await act(async () => { root = create(shell(false)); });
  await trayStart();
  expect(router.push).toHaveBeenCalledTimes(1);
  const abandoned = nextRoute();
  window.location.pathname = '/settings';
  await act(async () => root.update(shell(false)));
  await arrive(abandoned);
  expect(starts).toHaveLength(0);
});

test('one active meeting starts and saves once; a manual retry stays under user control', async () => {
  await mount();
  const dispose = listenWithAutomation();
  try {
    const detected = { ...call, active_media: true, notify: true };
    initialState = Promise.resolve({ is_recording: false });
    await act(async () => {
      emit('meeting-detected', detected);
      emit('meeting-detected', detected);
    });
    expect(starts).toHaveLength(1);
    expect(automatedRecording()).toEqual(call);
    setSystemTime(Date.now() + 65_000);
    initialState = Promise.resolve({ is_recording: true });
    await drainStop(() => emit('meeting-ended', call));
    expect(stopCalls).toBe(1);
    expect(saves).toEqual(['fixture-folder']);
    expect(automatedRecording()).toBeNull();
    await click('Start recording');
    await act(async () => emit('meeting-ended', call));
    expect(starts).toHaveLength(2);
    expect(stopCalls).toBe(1);
    expect(state.isRecording).toBe(true);
  } finally {
    dispose();
  }
});

test('releasing automatic Stop while routing to the recorder keeps the recording running', async () => {
  await mount();
  const dispose = listenWithAutomation();
  try {
    await autoStart();
    await arrive('/settings');
    initialState = Promise.resolve({ is_recording: true });
    await act(async () => emit('meeting-ended', call));
    expect(nextRoute()).toBe('/');
    endAutomatedRecording();
    await arrive('/');
    expect(stopCalls).toBe(0);
    expect(state.isRecording).toBe(true);
  } finally {
    dispose();
  }
});

test('an automatic Stop survives a route change before the recorder can listen', async () => {
  window.location.pathname = '/settings';
  await act(async () => { root = create(shell(false)); });
  const dispose = listenWithAutomation();
  try {
    initialState = Promise.resolve({ is_recording: false });
    await act(async () => emit('meeting-detected', { ...call, active_media: true, notify: false }));
    await arrive(nextRoute());
    expect(automatedRecording()).toEqual(call);
    await arrive('/settings');
    setSystemTime(Date.now() + 65_000);
    initialState = Promise.resolve({ is_recording: true });
    // The URL can change before React mounts the recording card.
    window.location.pathname = '/';
    await act(async () => emit('meeting-ended', call));
    expect(stopCalls).toBe(0);
    await drainStop(() => root.update(shell(true)));
    expect(stopCalls).toBe(1);
    expect(saves).toEqual(['fixture-folder']);
    expect(automatedRecording()).toBeNull();
  } finally {
    dispose();
  }
});

test('a late native Start cannot reclaim automation after the user switched it off', async () => {
  await mount();
  const dispose = listenWithAutomation();
  try {
    const response = Promise.withResolvers<void>();
    dropStartEvent = true;
    startResponse = response.promise;
    initialState = Promise.resolve({ is_recording: false });
    await act(async () => emit('meeting-detected', { ...call, active_media: true, notify: false }));
    expect(starts).toHaveLength(1);
    expect(automatedRecording()).toBeNull();
    saveLabsPreferences(defaultLabsPreferences);
    saveLabsPreferences({ ...defaultLabsPreferences, meetingAutomation: true });
    await act(async () => response.resolve());
    expect(state.isRecording).toBe(true);
    expect(automatedRecording()).toBeNull();
    expect(button('Stop recording').disabled).toBe(false);
  } finally {
    dispose();
  }
});

test('a detected call that expires before arrival cannot launch as an unowned user recording', async () => {
  window.location.pathname = '/settings';
  await act(async () => { root = create(shell(false)); });
  await autoStart();
  setSystemTime(Date.now() + 65_000);
  await arrive(nextRoute());
  expect(automatedRecording()).toBeNull();
  expect(starts).toHaveLength(0);
});

test('the real sidebar New recording button cancels an abandoned automatic launch', async () => {
  window.location.pathname = '/settings';
  await act(async () => { root = create(shell(false)); });
  await autoStart();
  const abandoned = nextRoute();
  const delayedCheck = prepareRecordingLaunch(router.push, { call, signal: new AbortController().signal });
  await click('New recording');
  delayedCheck();
  expect(nextRoute()).toBe('/');
  await arrive(abandoned); // A late completion of the original navigation.
  expect(starts).toHaveLength(0);
  await click('Start recording');
  expect(automatedRecording()).toBeNull();
  expect(starts).toHaveLength(1);
});

test('New recording on the recorder cancels a delayed tray claim and an automatic preflight', async () => {
  await mount();
  let releaseTray!: () => void;
  trayResponse = new Promise(resolve => { releaseTray = resolve; });
  await trayStart();
  await click('New recording');
  await act(async () => releaseTray());
  expect(starts).toHaveLength(0);

  let releaseModel!: () => void;
  modelReady = new Promise(resolve => { releaseModel = () => resolve(true); });
  await autoStart();
  expect(state.status).toBe(RecordingStatus.STARTING);
  await click('New recording');
  await act(async () => releaseModel());
  expect(starts).toHaveLength(0);
  expect(button('Start recording').disabled).toBe(false);
});

test('a tray claim that took over a minute cannot start recording on return', async () => {
  await mount();
  let release!: () => void;
  trayResponse = new Promise(resolve => { release = resolve; });
  await trayStart();
  setSystemTime(Date.now() + 61_000);
  await act(async () => release());
  expect(starts).toHaveLength(0);
});

test('an interrupted command start cannot replay on an unrelated visit', async () => {
  window.location.pathname = '/contacts';
  await act(async () => { root = create(shell(false)); });
  launchRecording(router.push);
  await arrive('/settings');
  await arrive('/');
  expect(starts).toHaveLength(0);
});

test('a plain recorder visit cannot claim another navigation, old session flags or an unowned event', async () => {
  window.location.pathname = '/settings';
  await act(async () => { root = create(shell(false)); });
  launchRecording(router.push);
  session.set('autoStartRecording', 'true');
  session.set('labsAutoStartPending', JSON.stringify({ ...call, at: Date.now() }));
  session.set('labsAutoRecordingProcess', JSON.stringify(call));
  await arrive('/');
  await act(async () => { window.dispatchEvent(new Event(START_RECORDING_EVENT)); });
  expect(starts).toHaveLength(0);
  await directStart();
  expect(starts).toHaveLength(1);
  expect(automatedRecording()).toBeNull();
});

test('an expired or ended call cannot begin capture after slow model preparation', async () => {
  await mount();
  for (const expired of [true, false]) {
    let release!: () => void;
    modelReady = new Promise(resolve => { release = () => resolve(true); });
    const callLifetime = new AbortController();
    await autoStart(callLifetime.signal);
    expect(state.status).toBe(RecordingStatus.STARTING);
    if (expired) setSystemTime(Date.now() + 61_000);
    else callLifetime.abort();
    await act(async () => release());
    expect(starts).toHaveLength(0);
    expect(button('Start recording').disabled).toBe(false);
    expect(automatedRecording()).toBeNull();
  }
});

test('a group launch crosses routes once with the requested title and no automation owner', async () => {
  window.location.pathname = '/groups';
  await act(async () => { root = create(shell(false)); });
  launchRecording(router.push, { group: { id: 'fixture', name: 'Fixture group' } });
  const href = nextRoute();
  await arrive(href);
  expect(automatedRecording()).toBeNull();
  setSystemTime(Date.now() + 3000);
  await act(async () => nativeStop());
  await arrive('/meetings');
  await arrive(href);
  expect(starts.map(start => start.meetingName)).toEqual(['Fixture group']);
});

test('tray retry after missing model and native validation failure retains both mutes', async () => {
  await mount();
  await click('Mute output');
  await click('Mute microphone');
  modelReady = Promise.resolve(false);
  await trayStart();
  expect(starts).toHaveLength(0);
  expect(button('Start recording').disabled).toBe(false);
  modelReady = Promise.resolve(true);
  failStart = true;
  await trayStart();
  expect(button('Start recording').disabled).toBe(false);
  expect(button('Unmute output').disabled).toBe(false);
  failStart = false;
  await trayStart();
  expect(starts.map(s => s.initialMutes)).toEqual(Array(2).fill({ microphone: true, system: true }));
  expect(button('Stop recording').disabled).toBe(false);
});

test('tray and detection checks during Stop cannot start on a subsequent ready render', async () => {
  await mount();
  await click('Start recording');
  setSystemTime(Date.now() + 2000);
  await act(async () => emit('recording-stopped'));
  let finishTake!: () => void;
  trayResponse = new Promise(resolve => { finishTake = resolve; });
  await trayStart();
  const detected = prepareRecordingLaunch(router.push, { call, signal: new AbortController().signal });
  await act(async () => emit('recording-stop-complete', { folder_path: 'fixture', call_api: true }));
  await act(async () => finishTake());
  await act(async () => detected());
  expect(starts).toHaveLength(1);
  expect(trayRequest).toBe(false);
  expect(button('Start recording').disabled).toBe(false);
});

test('failed automated start keeps both idle choices for retry without claiming the manual recording', async () => {
  await mount();
  await click('Mute output');
  await click('Mute microphone');
  failStart = true;
  await autoStart();
  expect(error).toHaveBeenCalledTimes(1);
  expect(automatedRecording()).toBeNull();
  expect(button('Unmute microphone').disabled).toBe(false);
  expect(button('Unmute output').disabled).toBe(false);
  failStart = false;
  await click('Start recording');
  expect(starts.map(s => s.initialMutes)).toEqual(Array(2).fill({ microphone: true, system: true }));
  expect(automatedRecording()).toBeNull();
  expect(changes).toEqual([]);
});

test('a malformed device choice reaches native validation instead of selecting the default', async () => {
  devices.micDevice = '';
  devices.systemDevice = 'Fixture (output)';
  failStart = true;
  await mount();
  await click('Start recording');
  expect(starts[0].micDeviceName).toBe('');
  expect(starts[0].systemDeviceName).toBe(devices.systemDevice);
  expect(error).toHaveBeenCalledTimes(1);
  expect(button('Start recording').disabled).toBe(false);
});

test('cold automatic start has no idle choices and takes ownership on success', async () => {
  window.location.pathname = '/meetings';
  await act(async () => { root = create(shell(false)); });
  await autoStart();
  await arrive(nextRoute());
  expect(starts).toEqual([{
    micDeviceName: null, systemDeviceName: null, meetingName: 'fixture',
    initialMutes: { microphone: false, system: false },
  }]);
  expect(automatedRecording()).toEqual(call);
  expect(changes).toEqual([]);
});

test('a stale idle snapshot cannot overwrite the new recording and its initial mutes', async () => {
  let resolve!: () => void;
  initialState = new Promise(done => { resolve = () => done({ is_recording: false }); });
  await mount();
  await click('Mute microphone');
  await directStart();
  await act(async () => resolve());
  expect(button('Unmute microphone')['aria-pressed']).toBe(true);
  expect(button('Stop recording').disabled).toBe(false);
});

test('one Start owns preflight even when an external start races the record button', async () => {
  await mount();
  let ready!: () => void;
  modelReady = new Promise(resolve => { ready = () => resolve(true); });
  await click('Mute microphone');
  await act(async () => {
    button('Start recording').onClick();
    launchRecording(noop);
    launchRecording(noop);
  });
  await act(async () => ready());
  expect(starts.map(s => s.initialMutes)).toEqual([{ microphone: true, system: false }]);
});

test('delayed live snapshots cannot undo either mute or pause/resume events', async () => {
  let tick!: () => void;
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = ((fn: () => void, ms: number) => {
    if (ms === 500) tick = fn;
    return 0;
  }) as unknown as typeof setInterval;
  try {
    await mount();
    await click('Start recording');
    for (const [event, field, old] of [
      ['microphone-mute-changed', 'isMicrophoneMuted', false],
      ['system-audio-mute-changed', 'isSystemAudioMuted', false],
      ['recording-paused', 'isPaused', false],
      ['recording-resumed', 'isPaused', true],
    ] as const) {
      let release!: () => void;
      const snapshot = {
        is_recording: true, is_paused: state.isPaused,
        is_microphone_muted: state.isMicrophoneMuted, is_system_audio_muted: state.isSystemAudioMuted,
      };
      initialState = new Promise(resolve => { release = () => resolve(snapshot); });
      tick();
      await act(async () => emit(event, { muted: true }));
      expect(state[field]).toBe(!old);
      await act(async () => release());
      expect(state[field]).toBe(!old);
    }
  } finally {
    globalThis.setInterval = realInterval;
  }
});

test('a Settings choice survives navigation; Start waits for the last scope and target save', async () => {
  let release!: () => void;
  saveReady = new Promise(resolve => { release = resolve; });
  await act(async () => { root = create(<Picker />); });
  await act(async () => choice.setOnlyApps(true));
  await act(async () => choice.addApp(fixtureApp));
  window.location.pathname = '/settings';
  launchRecording(router.push);
  await arrive(nextRoute());
  expect(capturedScopes).toEqual([]);
  const gain = patchRecordingPreferences({ system_gain: 1.5 });
  await act(async () => release());
  await gain;
  expect(capturedScopes).toEqual([['fixture.exe']]);
  expect(prefs.per_app_recording_enabled).toBe(true);
  expect(prefs.per_app_targets[0].executable).toBe('fixture.exe');
  expect(prefs.system_gain).toBe(1.5);
});

test('a failed restricted choice blocks capture until successfully stored', async () => {
  prefs.per_app_targets = [fixtureApp];
  await act(async () => { root = create(shell(true, true)); });
  let reject!: (error: Error) => void;
  saveReady = new Promise((_, fail) => { reject = fail; });
  await act(async () => choice.setOnlyApps(true));
  await click('Mute output');
  await click('Start recording');
  await act(async () => reject(new Error('fixture write failed')));
  expect(starts).toEqual([]);
  expect(choice.saveFailed && choice.onlyApps).toBe(true);
  expect(button('Unmute output').disabled).toBe(false);
  await directStart();
  expect(starts).toEqual([]);
  saveReady = Promise.resolve();
  await act(async () => choice.retrySave());
  expect(choice.saveFailed).toBe(false);
  await click('Start recording');
  expect(capturedScopes).toEqual([['fixture.exe']]);
  expect(starts[0].initialMutes.system).toBe(true);
});
