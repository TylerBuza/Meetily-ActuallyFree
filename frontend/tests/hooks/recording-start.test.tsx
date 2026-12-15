import React, { useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

const noop = () => {};
const childrenOnly = ({ children }: any) => <>{children}</>;
const events = new Map<string, (event: { payload: any }) => void>();
const session = new Map<string, string>();
const starts: any[] = [];
const capturedScopes: string[][] = [];
const changes: string[] = [];
const error = mock(noop);
const devices = { micDevice: null as string | null, systemDevice: null as string | null };
let failStart = false;
let modelReady: Promise<boolean>;
let initialState: Promise<{ is_recording: boolean }>;
let saveReady: Promise<void>;
let prefs: any;
const fixtureApp = { id: 'fixture', executable: 'fixture.exe', name: 'Fixture' };
function emit(name: string, payload: any = {}) {
  events.get(name)?.({ payload });
}
mock.module('@tauri-apps/api/event', () => ({
  listen: async (name: string, fn: any) => {
    events.set(name, fn);
    return () => events.delete(name);
  },
}));
mock.module('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args: any) => {
    switch (command) {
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
      case 'parakeet_has_available_models': return modelReady;
      case 'parakeet_is_model_loaded': return true;
      case 'start_recording_with_devices_and_meeting':
        starts.push(args);
        if (failStart) throw new Error('Could not read recording preferences');
        capturedScopes.push(prefs.per_app_recording_enabled
          ? prefs.per_app_targets.map((t: typeof fixtureApp) => t.executable)
          : ['all']);
        emit('recording-started', {
          is_microphone_muted: args.initialMutes?.microphone ?? false,
          is_system_audio_muted: args.initialMutes?.system ?? false,
        });
        break;
      case 'set_microphone_muted':
      case 'set_system_audio_muted':
        changes.push(`${command}:${args.muted}`);
        emit(command === 'set_microphone_muted' ? 'microphone-mute-changed' : 'system-audio-mute-changed', args);
        return args.muted;
    }
  },
}));
mock.module('sonner', () => ({ toast: Object.assign(() => {}, { error }) }));
mock.module('@/contexts/ConfigContext', () => ({ useConfig: () => ({ selectedDevices: devices }) }));
mock.module('@/services/configService', () => ({ configService: { getTranscriptConfig: async () => null } }));
mock.module('@/contexts/TranscriptContext', () => ({ useTranscripts: () => ({ clearTranscripts: noop, setMeetingTitle: noop }) }));
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => ({ meetings: [], setIsMeetingActive: noop }) }));
mock.module('@/lib/live-session', () => ({ automaticTitle: () => 'fixture', beginLiveSession: noop }));
mock.module('@/lib/analytics', () => ({ default: { trackButtonClick: noop } }));
mock.module('@/lib/recordingNotification', () => ({ showRecordingNotification: noop }));
mock.module('@/lib/groups', () => ({ readPendingGroup: noop, writePendingGroup: noop }));
mock.module('@/hooks/usePendingGroup', () => ({ usePendingGroup: () => [null, noop] }));
mock.module('@/hooks/usePlatform', () => ({ usePlatform: () => 'windows' }));
mock.module('@/components/recording/AppAudioSource', () => ({ AppAudioSource: noop, useAppAudioSupported: () => false }));
mock.module('@/components/groups/GroupBits', () => ({ GroupPicker: () => null }));
mock.module('@/components/DeviceSelection', () => ({ AudioDeviceCard: () => null }));
mock.module('@/components/LiveAudioVisualizer', () => ({ LiveAudioVisualizer: () => null }));
mock.module('@/components/ui/tooltip', () => ({
  Tooltip: childrenOnly, TooltipTrigger: childrenOnly, TooltipContent: () => null, Hint: childrenOnly,
}));
mock.module('@/components/ui/popover', () => ({
  Popover: childrenOnly, PopoverTrigger: childrenOnly, PopoverContent: () => null,
}));

const { RecordingControls } = await import('../../src/components/RecordingControls');
const { RecordingStateProvider, RecordingStatus, useRecordingState } = await import('../../src/contexts/RecordingStateContext');
const { useRecordingStart } = await import('../../src/hooks/useRecordingStart');
const { useAppAudio } = await import('../../src/hooks/useAppAudio');
const { patchRecordingPreferences } = await import('../../src/lib/recording-preferences');
const { markAutomatedStart, automatedRecording } = await import('../../src/lib/meeting-automation');
const { AUTO_START_KEY, START_RECORDING_EVENT, launchRecording } = await import('../../src/lib/recording-launch');
let choice: ReturnType<typeof useAppAudio>;
let state: ReturnType<typeof useRecordingState>;
let finishStop: () => void;
function Picker() {
  choice = useAppAudio();
  return null;
}
function Recorder() {
  const [active, setActive] = useState(false);
  state = useRecordingState();
  finishStop = () => { setActive(false); state.setStatus(RecordingStatus.IDLE); };
  const { isRecording } = state;
  const { handleRecordingStart, idleMutes, toggleIdleMute } = useRecordingStart(active, setActive);
  return <RecordingControls isRecording={isRecording} onRecordingStart={handleRecordingStart}
    idleMutes={idleMutes} onToggleIdleMute={toggleIdleMute}
    onRecordingStop={() => setActive(false)} isRecordingDisabled={false} />;
}
let root: ReactTestRenderer;
async function mount() {
  await act(async () => { root = create(<RecordingStateProvider><Recorder /></RecordingStateProvider>); });
}
const button = (label: string) => root.root.findByProps({ 'aria-label': label }).props;
const click = (label: string) => act(async () => { button(label).onClick(); });
const directStart = () => act(async () => { window.dispatchEvent(new Event(START_RECORDING_EVENT)); });
const call = { app: 'Fixture', process: 'fixture.exe' };
beforeEach(() => {
  Object.defineProperty(globalThis, 'window', { configurable: true,
    value: Object.assign(new EventTarget(), { location: { pathname: '/' } }) });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => session.get(key) ?? null, removeItem: (key: string) => session.delete(key),
    setItem: (key: string, value: string) => session.set(key, value),
  } });
  session.clear();
  starts.length = changes.length = capturedScopes.length = 0;
  prefs = { per_app_recording_enabled: false, per_app_targets: [] };
  saveReady = Promise.resolve();
  error.mockClear();
  failStart = false;
  devices.micDevice = devices.systemDevice = null;
  modelReady = Promise.resolve(true);
  initialState = Promise.resolve({ is_recording: false });
});
afterEach(() => { act(() => root.unmount()); });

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
  await act(async () => emit('recording-stopped'));
  await act(async () => finishStop());
  await click('Start recording');
  expect(starts[1].initialMutes).toEqual({ microphone: false, system: false });
});

test('tray start locks both idle lanes during model load and preserves output mute from the start event', async () => {
  await mount();
  await click('Mute output');
  let ready!: () => void;
  modelReady = new Promise(resolve => { ready = () => resolve(true); });
  await directStart();
  expect(button('Mute microphone').disabled).toBe(true);
  expect(button('Unmute output').disabled).toBe(true);
  await act(async () => ready());
  expect(starts[0].initialMutes).toEqual({ microphone: false, system: true });
  expect(changes).toEqual([]);
  expect(button('Unmute output')['aria-pressed']).toBe(true);
  expect(button('Mute microphone')['aria-pressed']).toBe(false);
});

test('failed automated start keeps both idle choices for retry without claiming the manual recording', async () => {
  await mount();
  await click('Mute output');
  await click('Mute microphone');
  failStart = true;
  markAutomatedStart(call);
  await directStart();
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
  markAutomatedStart(call);
  session.set(AUTO_START_KEY, 'true');
  await mount();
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
  (window.location as { pathname: string }).pathname = '/settings';
  const navigate = mock((_href: string) => {});
  launchRecording(navigate);
  expect(navigate).toHaveBeenCalledWith('/');
  (window.location as { pathname: string }).pathname = '/';
  await act(async () => root.update(<RecordingStateProvider><Recorder /></RecordingStateProvider>));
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
  await act(async () => { root = create(<RecordingStateProvider><Picker /><Recorder /></RecordingStateProvider>); });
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
