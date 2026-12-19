import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

const noop = () => {};
const childrenOnly = ({ children }: any) => <>{children}</>;
const error = mock((_title: string, _options?: unknown) => {});
const notify = mock(async (_message: { title: string; body: string; notificationType: string }) => {});
const persist = mock(async (preferences: any) => { prefs = preferences; });
const readStored = mock(async () => ({ ...prefs }));
const notifications = mock(async () => ({ recording_notifications: true }));
const start = mock(async (_args: any) => {});
const events = new Map<string, Set<(event: { payload: any }) => void>>();
const requests: { args: any; reply: (value: unknown) => void; reject: (error: unknown) => void }[] = [];
let prefs: any;
let snapshot: any;
let readSnapshot: () => Promise<any>;
let readPreferences: () => Promise<any>;
let live = true;
let platform = 'windows';
const change = (attempt_id: number, status: NonNullable<typeof config.outputSwitch>['status'], device_name = 'New', restoring = false) =>
  ({ session_id: snapshot.session_id, attempt_id, device_name, restoring, status });
const emit = (payload: unknown, name = 'recording-output-changed') =>
  act(async () => { events.get(name)?.forEach(fn => fn({ payload })); });

mock.module('@tauri-apps/api/event', () => ({
  listen: async (name: string, callback: (event: { payload: any }) => void) => {
    if (!events.has(name)) events.set(name, new Set());
    events.get(name)!.add(callback);
    return () => events.get(name)?.delete(callback);
  },
}));
mock.module('@tauri-apps/api/core', () => ({
  invoke: async (name: string, args: any) => {
    switch (name) {
      case 'get_onboarding_status': return { completed: true };
      case 'get_pending_crash_report': return null;
      case 'get_reconnection_status': return readSnapshot();
      case 'show_simple_notification': return notify(args);
      case 'attempt_device_reconnect': return new Promise((reply, reject) => requests.push({ args, reply, reject }));
      case 'get_recording_preferences': return readStored();
      case 'get_notification_settings': return notifications();
      case 'set_recording_preferences': return persist(args.preferences);
      case 'parakeet_has_available_models':
      case 'parakeet_is_model_loaded': return true;
      case 'start_recording_with_devices_and_meeting': return start(args);
      case 'get_audio_devices': return [
        { name: 'Built-in', device_type: 'Input' }, { name: 'Headset', device_type: 'Input' },
        { name: 'USB', device_type: 'Input' }, { name: 'Old', device_type: 'Output' },
        { name: 'New', device_type: 'Output' }, { name: 'Desk', device_type: 'Output' },
      ];
      case 'get_ollama_models':
      case 'get_recordable_apps': return [];
    }
  },
}));
mock.module('sonner', () => ({ toast: { error } }));
mock.module('@tauri-apps/plugin-store', () => ({ Store: { load: async () => ({ get: noop }) } }));
mock.module('@/contexts/TranscriptContext', () => ({ useTranscripts: () => ({ setMeetingTitle: noop, clearTranscripts: noop }) }));
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => ({ meetings: [], setIsMeetingActive: noop }) }));
mock.module('@/services/configService', () => ({ configService: {
  getModelConfig: async () => null, getTranscriptConfig: async () => null,
  getRecordingPreferences: () => readPreferences(),
} }));
mock.module('@/contexts/RecordingStateContext', () => ({
  useRecordingState: () => ({
    isRecording: live, isPaused: live, canStart: !live, status: live ? 'recording' : 'idle',
    cancelPreflight: noop, setStatus: noop,
    claimStart: () => live ? null : { isCurrent: () => true, release: noop, confirmStarted: noop },
  }),
  RecordingStatus: { IDLE: 'idle', RECORDING: 'recording', STARTING: 'starting' },
}));
mock.module('@/hooks/usePlatform', () => ({ usePlatform: () => platform }));
mock.module('@/hooks/usePendingGroup', () => ({ usePendingGroup: () => [null, noop] }));
mock.module('@/lib/analytics', () => ({ default: { trackButtonClick: noop } }));
mock.module('@/components/groups/GroupBits', () => ({ GroupPicker: noop }));
mock.module('@/components/recording/AppAudioSource', () => ({
  AppAudioSource: noop, useAppAudioSupported: () => platform !== 'linux',
}));
mock.module('@/components/LiveAudioVisualizer', () => ({ LiveAudioVisualizer: noop }));
mock.module('@/components/ui/tooltip', () => ({
  Tooltip: childrenOnly, TooltipTrigger: childrenOnly, TooltipContent: noop, Hint: childrenOnly,
}));
// Render the actual RecordingVoiceLane → AudioDeviceCard → radio buttons.
// Only the floating portal and DOM measurement are absent from this renderer.
mock.module('@/components/ui/popover', () => ({
  Popover: childrenOnly, PopoverAnchor: childrenOnly, PopoverTrigger: childrenOnly, PopoverContent: childrenOnly,
}));
const { ConfigProvider, useConfig } = await import('../../src/contexts/ConfigContext');
const { useRecordingStartup } = await import('../../src/hooks/useRecordingStartup');
const { RecordingControls } = await import('../../src/components/RecordingControls');
const { RecordingSettings } = await import('../../src/components/RecordingSettings');
const { useRecordingStart } = await import('../../src/hooks/useRecordingStart');
let config: ReturnType<typeof useConfig>;
let root: ReactTestRenderer;
function Observe() {
  config = useConfig();
  return null;
}
function Recorder() {
  const { handleRecordingStart, idleMutes, toggleIdleMute } = useRecordingStart();
  return <RecordingControls isRecording={live} onRecordingStart={handleRecordingStart} onRecordingStop={noop}
    idleMutes={idleMutes} onToggleIdleMute={toggleIdleMute} />;
}
function Shell({ page }: { page: boolean | 'settings' }) {
  const { savedDevices } = useRecordingStartup(false);
  return (
    <ConfigProvider savedDevices={savedDevices}>
      <Observe />
      {page === 'settings' ? <RecordingSettings /> : page && <Recorder />}
    </ConfigProvider>
  );
}
const shell = (page: boolean | 'settings' = true) => <Shell page={page} />;
const mount = (page: boolean | 'settings' = true) => act(async () => { root = create(shell(page)); });
const reload = async () => {
  await act(async () => { root.unmount(); });
  await mount();
};
function delayedRead() {
  let resolve!: (value: unknown) => void;
  const pending = new Promise<unknown>(done => { resolve = done; });
  return { read: () => pending, release: (value: unknown) => act(async () => { resolve(value); }) };
}
const navigate = (page: boolean | 'settings') => act(async () => { root.update(shell(page)); });
async function nextStart() {
  live = false;
  await navigate(true);
  const button = root.root.findByProps({ 'aria-label': 'Start recording' });
  expect(button.props.disabled).toBe(false);
  await act(async () => { button.props.onClick(); });
  expect(start).toHaveBeenCalledTimes(1);
  return start.mock.calls[0][0];
}
const button = (label: string) => root.root.findAllByType('button').find(
  node => node.findAllByType('span').some(span => span.props.children === label) || node.props.children === label,
);
async function pick(name: string, label = 'System audio') {
  await act(async () => { button(label)!.props.onClick(); });
  const radio = button(name)!;
  expect(radio.props.role).toBe('radio');
  await act(async () => { radio.props.onClick(); });
}
const reply = (index: number, value: unknown) => act(async () => { requests[index].reply(value); });
const view = () => JSON.stringify(root.toJSON());

beforeEach(() => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), {
    setTimeout, clearTimeout,
    matchMedia: () => ({ matches: true }),
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  }) });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => null } });
  Object.assign(globalThis, { document: new EventTarget() });
  prefs = { preferred_mic_device: null, preferred_system_device: 'Old (output)', system_gain: 1.5 };
  snapshot = { session_id: 41, last_request_id: 0, output_switch: null };
  readSnapshot = async () => ({ ...snapshot });
  readPreferences = async () => ({ ...prefs });
  live = true;
  platform = 'windows';
  requests.length = 0;
  events.clear();
  error.mockClear();
  notify.mockClear();
  persist.mockClear();
  readStored.mockClear();
  notifications.mockClear();
  start.mockClear();
});
afterEach(() => { act(() => root?.unmount()); });

test('recording refreshes leave the configuration context stable until a preference changes', async () => {
  await mount(false);
  const before = config;
  await navigate(false);
  expect(config).toBe(before);
  act(() => config.updateRecordingsLocation('Chosen'));
  expect(config).not.toBe(before);
  expect(config.recordingsLocation).toBe('Chosen');
});

test('General retries only the failed section and a late folder read cannot undo a new choice', async () => {
  live = false;
  await mount(false);
  const folder = delayedRead();
  readStored.mockImplementationOnce(folder.read);
  notifications.mockRejectedValueOnce(new Error('Offline'));
  let pending!: Promise<void>;
  const log = console.error;
  try {
    console.error = noop;
    await act(async () => { pending = config.loadPreferences(); });
    expect(config.isLoadingPreferences).toBe(true);
    expect(config.recordingsLocation).toBeNull();
    act(() => config.updateRecordingsLocation('New'));
    await folder.release({ save_folder: 'Old' });
    await act(async () => pending);
  } finally {
    console.error = log;
  }
  expect(config.notificationSettings).toBeNull();
  expect(config.recordingsLocation).toBe('New');
  await act(async () => config.loadPreferences());
  expect(config.notificationSettings?.recording_notifications).toBe(true);
  expect(config.recordingsLocation).toBe('New');
  await act(async () => config.loadPreferences());
  expect(notifications).toHaveBeenCalledTimes(2);
  expect(readStored).toHaveBeenCalledTimes(1);
});

test('idle tab order excludes pause and compact controls while device controls stay available', async () => {
  live = false;
  await mount();
  const actions = () => root.root.findAllByType('button').map(node => node.props['aria-label']);
  expect(actions()).toContain('Start recording');
  expect(actions()).toContain('Input settings');
  expect(actions()).toContain('Output settings');
  expect(actions()).not.toContain('Pause recording');
  expect(actions()).not.toContain('Shrink to floating bar');
  live = true;
  await navigate(true);
  expect(actions()).toContain('Stop recording');
  expect(actions()).toContain('Shrink to floating bar');
  expect(actions().some(label => label === 'Pause recording' || label === 'Resume recording')).toBe(true);
});

test('paused Windows output switch stays pending; failure while away survives navigation and retry', async () => {
  await mount();
  await pick('New');
  expect(requests[0].args).toEqual({ deviceName: 'New', deviceType: 'SystemAudio', sessionId: 41, requestId: 1 });
  await reply(0, change(1, 'pending'));
  expect(view()).toContain('Waiting for playback');
  expect(prefs.preferred_system_device).toBe('Old (output)');
  await navigate(false);
  await emit(change(1, 'failed'));
  expect(error).toHaveBeenCalledTimes(1);
  await navigate(true);
  expect(view()).toContain('System audio is off');
  expect(config.selectedDevices.systemDevice).toBe('Old (output)');
  await act(async () => { button('Retry')!.props.onClick(); });
  expect(requests[1].args).toEqual({ ...requests[0].args, requestId: 2 });
  await emit(change(2, 'confirmed'));
  await reply(1, change(2, 'pending'));
  await emit(change(1, 'failed'));
  expect(error).toHaveBeenCalledTimes(1);
  expect(view()).not.toContain('Waiting for playback');
  expect(view()).not.toContain('System audio is off');
  expect(prefs.preferred_system_device).toBe('New (output)');
  expect(config.selectedDevices.systemDevice).toBe('New (output)');
});

test('a pending rollback is not a successful new choice, including delayed failure and restored capture', async () => {
  await mount();
  await pick('New');
  await reply(0, change(1, 'pending', 'Old', true));
  expect(view()).toContain('Restoring Old');
  await emit(change(1, 'failed', 'Old', true));
  expect(view()).toContain('Could not restore Old');
  expect(prefs.preferred_system_device).toBe('Old (output)');
  await pick('Desk');
  await reply(1, change(2, 'pending', 'Desk'));
  await pick('New');
  await reply(2, change(3, 'pending', 'Desk', true));
  await emit(change(3, 'confirmed', 'Desk', true));
  expect(view()).toContain('Restored Desk');
  expect(prefs.preferred_system_device).toBe('Old (output)');
  expect(config.selectedDevices.systemDevice).toBe('Old (output)');
});

test('a hidden main window sends one actionable native warning for a failed rollback, even while paused', async () => {
  await mount();
  await pick('New');
  await reply(0, change(1, 'pending', 'Old', true));
  Object.assign(document, { visibilityState: 'hidden', hidden: true });
  expect(notify).not.toHaveBeenCalled();
  const lost = change(1, 'failed', 'Old', true);
  await emit(lost);
  await emit(lost);
  expect(notify).toHaveBeenCalledTimes(1);
  const [warning] = notify.mock.calls[0];
  expect(warning.notificationType).toBe('RecordingWarning');
  expect(warning.title).toBe('System audio is not being captured');
  expect(warning.body).toContain('Output settings');
  expect(warning.body).not.toMatch(/microphone|recording continues/i);
  expect(error).toHaveBeenCalledTimes(1);
  expect(view()).toContain('Retry');
  await emit({ stage: 'stopping_audio', session_id: 41 }, 'recording-shutdown-progress');
  await emit(change(2, 'failed'));
  expect(notify).toHaveBeenCalledTimes(1);
});

test('newer output wins over late IPC replies; microphone and preference fields remain independent', async () => {
  await mount();
  await pick('New');
  await pick('Desk');
  await pick('USB', 'Microphone');
  expect(requests[2].args).toEqual({ deviceName: 'USB', deviceType: 'Microphone', sessionId: 41, requestId: 3 });
  await reply(2, true);
  await reply(1, change(2, 'pending', 'Desk'));
  await reply(0, change(1, 'confirmed'));
  await emit(change(1, 'failed'));
  expect(view()).toContain('Waiting for playback');
  await navigate(false);
  await emit(change(2, 'confirmed', 'Desk'));
  await navigate(true);
  expect(prefs).toEqual({ preferred_mic_device: 'USB (input)', preferred_system_device: 'Desk (output)', system_gain: 1.5 });
  expect(config.selectedDevices).toEqual({ micDevice: 'USB (input)', systemDevice: 'Desk (output)' });
  expect(error).not.toHaveBeenCalled();
});

for (const failure of ['missing', 'rolled back']) {
  test(`rapid mic choices keep the effective USB mic when the later headset is ${failure}`, async () => {
    prefs.preferred_mic_device = 'Built-in (input)';
    await mount();
    await pick('USB', 'Microphone');
    await pick('Headset', 'Microphone');
    await reply(0, true);
    expect(requests.map(request => request.args.deviceName)).toEqual(['USB', 'Headset']);
    if (failure === 'missing') await reply(1, false);
    else await act(async () => { requests[1].reject('Headset failed to start'); });
    expect(config.selectedDevices.micDevice).toBe('USB (input)');
    expect(prefs.preferred_mic_device).toBe('USB (input)');
    expect(persist).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(button('Microphone')!.findAllByType('span').some(span => span.props.children === 'USB')).toBe(true);
  });
}

test('the mic lane keeps only the newest queued choice and does not block output', async () => {
  await mount();
  await pick('USB', 'Microphone');
  await pick('Headset', 'Microphone');
  await pick('Built-in', 'Microphone');
  await pick('Desk');
  expect(requests.map(request => request.args.deviceName)).toEqual(['USB', 'Desk']);
  await reply(1, change(2, 'confirmed', 'Desk'));
  await reply(0, true);
  expect(requests[2].args).toEqual({ deviceName: 'Built-in', deviceType: 'Microphone', sessionId: 41, requestId: 3 });
  await reply(2, true);
  expect(config.selectedDevices).toEqual({ micDevice: 'Built-in (input)', systemDevice: 'Desk (output)' });
  expect(prefs.preferred_mic_device).toBe('Built-in (input)');
  expect(prefs.preferred_system_device).toBe('Desk (output)');
});

test('Stop retires both the in-flight and queued microphone choices', async () => {
  await mount();
  await pick('USB', 'Microphone');
  await pick('Headset', 'Microphone');
  await emit({ stage: 'stopping_audio', session_id: 41 }, 'recording-shutdown-progress');
  await reply(0, true);
  expect(requests).toHaveLength(1);
  expect(persist).not.toHaveBeenCalled();
  expect(config.selectedDevices.micDevice).toBeNull();
});

test('recovery reads the current attempt; a missing device leaves that pending output observable', async () => {
  snapshot.last_request_id = 4;
  snapshot.output_switch = change(3, 'pending');
  await mount();
  expect(view()).toContain('Waiting for playback');
  await pick('Desk');
  expect(requests[0].args.requestId).toBe(5);
  // The older pending snapshot arrives after the notification.
  await emit(change(3, 'failed'));
  await reply(0, false);
  expect(view()).toContain('System audio is off');
  expect(prefs.preferred_system_device).toBe('Old (output)');
});

test('a recovered confirmation persists once even when its event and stale preference hydration race the snapshot', async () => {
  const status = delayedRead();
  const hydration = delayedRead();
  const initial = { ...prefs, preferred_mic_device: 'USB (input)' };
  readSnapshot = status.read;
  readPreferences = hydration.read;
  snapshot.last_request_id = 4;
  snapshot.output_switch = change(3, 'confirmed');
  await mount();
  await emit(snapshot.output_switch);
  await status.release(snapshot);
  await emit(change(3, 'pending'));
  await hydration.release(initial);
  expect(persist).toHaveBeenCalledTimes(1);
  expect(prefs.preferred_system_device).toBe('New (output)');
  expect(config.selectedDevices).toEqual({ micDevice: 'USB (input)', systemDevice: 'New (output)' });
  readPreferences = async () => ({ ...prefs });
  await reload();
  await emit(snapshot.output_switch);
  expect(persist).toHaveBeenCalledTimes(1);
  expect(config.selectedDevices.systemDevice).toBe('New (output)');
  expect(notify).not.toHaveBeenCalled();
});

for (const [began, finished] of [['before', 'after'], ['during', 'during'], ['during', 'after']]) {
  test(`Settings read begun ${began} and finished ${finished} recovery save respects the next Start`, async () => {
    const settings = delayedRead();
    const writing = delayedRead();
    const old = { ...prefs, preferred_mic_device: 'USB (input)', auto_save: true, file_format: 'mp4', save_folder: 'Fixture' };
    prefs = old;
    snapshot.last_request_id = 1;
    snapshot.output_switch = change(1, 'confirmed');
    persist.mockImplementationOnce(async updated => { await writing.read(); prefs = updated; });
    if (began === 'before') {
      readStored.mockImplementationOnce(settings.read);
      await mount('settings');
    } else {
      await mount();
      readStored.mockImplementationOnce(settings.read);
      await navigate('settings');
    }
    const saving = persist.mock.calls.length;
    if (finished === 'during') await settings.release(old);
    const selectedWhileSaving = config.selectedDevices.systemDevice;
    await writing.release(null);
    if (finished === 'after') await settings.release(old);
    expect(saving).toBe(1);
    expect(view()).toContain('Fixture');
    expect(prefs.preferred_system_device).toBe('New (output)');
    expect(await nextStart()).toMatchObject({ micDeviceName: 'USB (input)', systemDeviceName: 'New (output)' });
    expect(selectedWhileSaving).toBe('New (output)');
    expect(config.selectedDevices.systemDevice).toBe('New (output)');
  });
}

test('a late read from unmounted Settings preserves a pending switch and its last confirmed choice', async () => {
  await mount();
  const old = { ...prefs };
  const settings = delayedRead();
  readStored.mockImplementationOnce(settings.read);
  await navigate('settings');
  await navigate(true);
  await pick('New');
  await reply(0, change(1, 'confirmed'));
  await pick('Desk');
  await reply(1, change(2, 'pending', 'Desk'));
  await settings.release(old);
  expect(view()).toContain('Waiting for playback');
  expect(config.outputSwitch).toEqual(change(2, 'pending', 'Desk'));
  expect(prefs.preferred_system_device).toBe('New (output)');
  expect((await nextStart()).systemDeviceName).toBe('New (output)');
});

test('Settings opened after a failed save keeps the deliberate picker choice for Start', async () => {
  live = false;
  await mount();
  persist.mockRejectedValueOnce(new Error('storage unavailable'));
  await pick('USB', 'Microphone');
  await navigate('settings');
  expect(error).toHaveBeenCalledTimes(1);
  expect(prefs.preferred_mic_device).toBeNull();
  expect(await nextStart()).toMatchObject({ micDeviceName: 'USB (input)', systemDeviceName: 'Old (output)' });
});

test('delayed provider hydration fills the untouched lane but respects an explicit default', async () => {
  live = false;
  const hydration = delayedRead();
  readPreferences = hydration.read;
  const initial = { ...prefs, preferred_mic_device: 'USB (input)' };
  prefs = initial;
  await mount();
  await act(async () => config.selectDevice('SystemAudio', 'default'));
  await hydration.release(initial);
  expect(prefs.preferred_system_device).toBeNull();
  expect(await nextStart()).toMatchObject({ micDeviceName: 'USB (input)', systemDeviceName: null });
});

test('a recovered output failure warns once across equivalent events and reloads, then independently per session', async () => {
  snapshot.last_request_id = 3;
  snapshot.output_switch = change(3, 'failed', 'Old', true);
  await mount();
  await emit(snapshot.output_switch);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(error).toHaveBeenCalledTimes(1);
  await reload();
  expect(view()).toContain('Could not restore Old');
  expect(view()).toContain('Retry');
  expect(notify).toHaveBeenCalledTimes(1);
  expect(error).toHaveBeenCalledTimes(1);
  snapshot.session_id++;
  snapshot.output_switch = change(3, 'failed');
  await reload();
  expect(notify).toHaveBeenCalledTimes(2);
  expect(persist).not.toHaveBeenCalled();
});

test('a confirmation without an event retries a failed preference write on the next reload only', async () => {
  snapshot.last_request_id = 1;
  snapshot.output_switch = change(1, 'confirmed');
  persist.mockRejectedValueOnce(new Error('storage unavailable'));
  await mount();
  expect(error).toHaveBeenCalledTimes(1);
  expect(prefs.preferred_system_device).toBe('Old (output)');
  await navigate('settings');
  expect(config.selectedDevices.systemDevice).toBe('New (output)');
  await reload();
  expect(prefs.preferred_system_device).toBe('New (output)');
  await reload();
  expect(persist).toHaveBeenCalledTimes(2);
  expect(notify).not.toHaveBeenCalled();
});

test('only the latest same-session observation acts when events overtake a terminal snapshot', async () => {
  const status = delayedRead();
  readSnapshot = status.read;
  snapshot.last_request_id = 3;
  snapshot.output_switch = change(3, 'failed');
  await mount();
  await emit(change(4, 'confirmed', 'Desk'));
  await emit(change(4, 'pending', 'Desk'));
  await emit(change(3, 'failed'));
  await emit({ ...change(11, 'failed'), session_id: 40 });
  await status.release(snapshot);
  expect(persist).toHaveBeenCalledTimes(1);
  expect(prefs.preferred_system_device).toBe('Desk (output)');
  expect(view()).not.toContain('Waiting for playback');
  expect(error).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
});

test('a recovered confirmed rollback never saves, and Stop invalidates an unread terminal snapshot', async () => {
  snapshot.output_switch = change(1, 'confirmed', 'Desk', true);
  await mount();
  expect(view()).toContain('Restored Desk');
  expect(persist).not.toHaveBeenCalled();
  const status = delayedRead();
  readSnapshot = status.read;
  await reload();
  await emit({ stage: 'stopping_audio', session_id: 41 }, 'recording-shutdown-progress');
  await emit({ stage: 'stopping_audio', session_id: 40 }, 'recording-shutdown-progress');
  await status.release({ ...snapshot, output_switch: change(2, 'confirmed') });
  await emit(change(3, 'failed'));
  expect(persist).not.toHaveBeenCalled();
  expect(notify).not.toHaveBeenCalled();
  expect(config.outputSwitch).toBeNull();
});

test('local Stop retires a quiet output before the shutdown event and before its delayed IPC reply', async () => {
  await mount();
  await pick('New');
  await emit(change(1, 'pending'));
  expect(view()).toContain('Waiting for playback');
  await act(async () => { root.root.findByProps({ 'aria-label': 'Stop recording' }).props.onClick(); });
  await reply(0, change(1, 'confirmed'));
  await emit(change(1, 'failed'));
  expect(error).not.toHaveBeenCalled();
  expect(view()).not.toContain('Waiting for playback');
  expect(config.selectedDevices.systemDevice).toBe('Old (output)');
  expect(prefs.preferred_system_device).toBe('Old (output)');
});

test('a rejected device request cannot warn after native Stop takes the session but before its event', async () => {
  await mount();
  await pick('New');
  snapshot.session_id = null;
  await reply(0, false);
  expect(error).not.toHaveBeenCalled();
  expect(config.selectedDevices.systemDevice).toBe('Old (output)');
});

test('a rejection after native Stop also retires the waiting mic before the shutdown event', async () => {
  await mount();
  await pick('USB', 'Microphone');
  await pick('Headset', 'Microphone');
  snapshot.session_id = null;
  await reply(0, false);
  expect(requests).toHaveLength(1);
  expect(error).not.toHaveBeenCalled();
  expect(config.selectedDevices.micDevice).toBeNull();
});

test('Stop, a new session and a delayed old Stop ignore stale switches, replies and warnings', async () => {
  await mount();
  await pick('New');
  const stale = change(1, 'confirmed');
  const stop = { stage: 'stopping_audio', session_id: 41 };
  await emit(stop, 'recording-shutdown-progress');
  await emit(stale);
  expect(prefs.preferred_system_device).toBe('Old (output)');
  live = false;
  await navigate(true);
  snapshot.session_id++;
  live = true;
  await navigate(true);
  await pick('Desk');
  expect(requests[1].args.sessionId).toBe(42);
  await emit(stop, 'recording-shutdown-progress');
  await reply(1, change(1, 'pending', 'Desk'));
  await reply(0, stale);
  await emit({ ...stale, status: 'failed' });
  expect(error).not.toHaveBeenCalled();
  expect(prefs.preferred_system_device).toBe('Old (output)');
  await emit(change(1, 'confirmed', 'Desk'));
  expect(prefs.preferred_system_device).toBe('Desk (output)');
});

test('idle choices save directly; Linux keeps boolean results; Mac and chosen apps do not offer output radios', async () => {
  live = false;
  await mount();
  await pick('New');
  expect(requests).toHaveLength(0);
  expect(prefs.preferred_system_device).toBe('New (output)');
  live = true;
  platform = 'linux';
  await navigate(true);
  await pick('Desk');
  await reply(0, true);
  expect(prefs.preferred_system_device).toBe('Desk (output)');
  platform = 'macos';
  await navigate(true);
  expect(button('System audio')!.props.disabled).toBe(true);
  await navigate(false);
  platform = 'windows';
  prefs.per_app_recording_enabled = true;
  prefs.per_app_targets = [{ name: 'Fixture', executable: 'fixture.exe' }];
  await navigate(true);
  expect(button('System audio')).toBeUndefined();
  expect(requests).toHaveLength(1);
});
