import React, { useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

const noop = () => {};
const childrenOnly = ({ children }: any) => <>{children}</>;
const events = new Map<string, (event: { payload: any }) => void>();
const session = new Map<string, string>();
const starts: any[] = [];
const changes: string[] = [];
const error = mock(noop);
const devices = { micDevice: null as string | null, systemDevice: null as string | null };
let failStart = false;
let modelReady: Promise<boolean>;
let initialState: Promise<{ is_recording: boolean }>;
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
      case 'get_recording_preferences': return {};
      case 'parakeet_has_available_models': return modelReady;
      case 'parakeet_is_model_loaded': return true;
      case 'start_recording_with_devices_and_meeting':
        starts.push(args);
        if (failStart) throw new Error('Could not read recording preferences');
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
const { RecordingStateProvider, useRecordingState } = await import('../../src/contexts/RecordingStateContext');
const { useRecordingStart } = await import('../../src/hooks/useRecordingStart');
const { markAutomatedStart, automatedRecording } = await import('../../src/lib/meeting-automation');
const { AUTO_START_KEY, START_RECORDING_EVENT } = await import('../../src/lib/recording-launch');
function Recorder() {
  const [active, setActive] = useState(false);
  const { isRecording } = useRecordingState();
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
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => session.get(key) ?? null, removeItem: (key: string) => session.delete(key),
    setItem: (key: string, value: string) => session.set(key, value),
  } });
  session.clear();
  starts.length = changes.length = 0;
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
