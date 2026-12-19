import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';

type Handler = (event: { payload: unknown }) => void;
const handlers = new Map<string, Handler>();
const commands: string[] = [];
const notifications: unknown[] = [];
const prompts: Array<{ title: string; action?: { onClick(): void } }> = [];
const error = mock((_message: string) => {});
let endSubscription: Promise<void>;
let readState: () => Promise<unknown>;
let settings: { enabled: boolean; ignored_apps: string[] };

mock.module('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: Handler) => {
    if (name === 'meeting-ended') await endSubscription;
    handlers.set(name, handler);
    return () => handlers.delete(name);
  },
}));
mock.module('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args: { settings: typeof settings }) => {
    commands.push(command);
    switch (command) {
      case 'get_meeting_detection_settings': return settings;
      case 'set_meeting_detection_settings': settings = args.settings; return;
      case 'get_recording_state': return readState();
      case 'show_simple_notification': notifications.push(args); return;
      case 'start_meeting_detection':
      case 'stop_meeting_detection': return;
      default: throw new Error(`Unexpected IPC ${command}`);
    }
  },
}));
mock.module('sonner', () => ({
  toast: Object.assign((title: string, options: object) => prompts.push({ title, ...options }), { error }),
}));

const { listenForMeetings } = await import('../../src/lib/meeting-detection');
const { automatedRecording, beginAutomatedRecording, endAutomatedRecording } = await import('../../src/lib/meeting-automation');
const {
  cancelRecordingLaunch, takeRecordingLaunch, requestRecordingStop, takeRecordingStop, STOP_RECORDING_EVENT,
} = await import('../../src/lib/recording-launch');
const { setLabsFeature } = await import('../../src/lib/labs-features');

const call = { app: 'Microsoft Teams', process: 'ms-teams.exe' };
const detected = { ...call, active_media: true, notify: true };
const emit = (name: string, payload: unknown) => handlers.get(name)!({ payload });
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
let dispose: () => void;
let stops: number;
function mount() {
  dispose = listenForMeetings(() => { throw new Error('Fixture is already on the recording page'); });
}

beforeEach(() => {
  for (const key of ['localStorage', 'sessionStorage']) {
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, key, { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    } });
  }
  Object.defineProperty(globalThis, 'window', { configurable: true,
    value: Object.assign(new EventTarget(), { location: new URL('http://fixture.test/') }) });
  window.addEventListener(STOP_RECORDING_EVENT, event => {
    if (takeRecordingStop(event)) stops++;
  });
  commands.length = notifications.length = prompts.length = stops = 0;
  error.mockClear();
  settings = { enabled: false, ignored_apps: ['lghub'] };
  readState = async () => ({ is_recording: false });
  endSubscription = Promise.resolve();
});
afterEach(async () => {
  dispose();
  cancelRecordingLaunch();
  setSystemTime();
  await flush();
  expect(handlers.size).toBe(0);
});

test('startup waits for both subscriptions and ignores a disposed mount', async () => {
  const gate = Promise.withResolvers<void>();
  endSubscription = gate.promise;
  mount();
  await flush();
  expect(commands).toEqual([]);
  dispose();
  gate.resolve();
  await flush();
  expect(commands).toEqual([]);
  mount();
  await flush();
  expect(commands).toEqual(['start_meeting_detection']);
});

test('opt-in enables detection without resetting ignores; only active capture can auto-start', async () => {
  mount();
  await flush();
  emit('meeting-detected', detected);
  expect(takeRecordingLaunch()).toBeNull();
  expect(notifications).toEqual([{
    notificationType: 'MeetingDetected', title: 'Microsoft Teams meeting detected', body: 'Start recording this meeting now?',
  }]);
  prompts[0].action!.onClick();
  expect(takeRecordingLaunch()).not.toHaveProperty('call');
  emit('start-recording-from-notification', {});
  expect(takeRecordingLaunch()).not.toHaveProperty('call');
  emit('meeting-detected', { app: 'Browser meeting', process: 'chrome.exe', active_media: true, notify: false });
  expect(prompts.at(-1)?.title).toBe('Browser meeting detected');
  await setLabsFeature('meetingAutomation', true);
  expect(settings).toEqual({ enabled: true, ignored_apps: ['lghub'] });
  emit('meeting-detected', { ...detected, notify: false, active_media: false });
  expect(prompts).toHaveLength(3);
  expect(notifications).toHaveLength(1);
  expect(takeRecordingLaunch()).toBeNull();
  emit('meeting-detected', detected);
  emit('meeting-detected', detected); // A redelivery must not cancel the first preflight.
  await flush();
  expect(commands.filter(cmd => cmd === 'get_recording_state')).toHaveLength(1);
  expect(takeRecordingLaunch()).toMatchObject({ call });
  expect(takeRecordingLaunch()).toBeNull();
  expect(automatedRecording()).toBeNull();
  expect(prompts).toHaveLength(3);
  expect(notifications).toHaveLength(1);
});

test('end and opt-out invalidate pending starts even if a state check finishes later', async () => {
  mount();
  await setLabsFeature('meetingAutomation', true);
  for (const cancel of ['end', 'opt-out']) {
    const gate = Promise.withResolvers<{ is_recording: boolean }>();
    readState = () => gate.promise;
    emit('meeting-detected', detected);
    if (cancel === 'end') emit('meeting-ended', call);
    else {
      await setLabsFeature('meetingAutomation', false);
      await setLabsFeature('meetingAutomation', true);
    }
    gate.resolve({ is_recording: false });
    await flush();
    expect(takeRecordingLaunch()).toBeNull();
    expect(stops).toBe(0);
  }
});

test('an existing recording or unreadable recorder state cannot authorize a new start', async () => {
  mount();
  await setLabsFeature('meetingAutomation', true);
  for (const read of [async () => ({ is_recording: true }), async () => ({}), async () => { throw new Error('fixture'); }]) {
    readState = read;
    emit('meeting-detected', detected);
    await flush();
    expect(takeRecordingLaunch()).toBeNull();
    emit('meeting-ended', call);
    expect(stops).toBe(0);
  }
  expect(error).toHaveBeenCalledTimes(2);
  readState = async () => ({ is_recording: false });
  emit('meeting-detected', detected);
  await flush();
  expect(takeRecordingLaunch()).toMatchObject({ call });
});

test('only a matching, still-owned automated recording receives Stop', async () => {
  mount();
  await setLabsFeature('meetingAutomation', true);
  readState = async () => ({ is_recording: true });
  emit('meeting-ended', call); // Manual recording.
  beginAutomatedRecording(call);
  emit('meeting-ended', { app: 'Zoom', process: 'zoom.exe' });
  await flush();
  expect(stops).toBe(0);
  emit('meeting-ended', call);
  endAutomatedRecording(); // User chose to keep recording during the state read.
  await flush();
  expect(stops).toBe(0);
  beginAutomatedRecording(call);
  emit('meeting-ended', call);
  emit('meeting-ended', call);
  await flush();
  expect(stops).toBe(1);
});

test('a delayed end check cannot stop a later call in the same executable', async () => {
  mount();
  await setLabsFeature('meetingAutomation', true);
  const gate = Promise.withResolvers<{ is_recording: boolean }>();
  readState = () => gate.promise;
  beginAutomatedRecording(call);
  emit('meeting-ended', call);
  endAutomatedRecording();
  beginAutomatedRecording(call);
  gate.resolve({ is_recording: true });
  await flush();
  expect(stops).toBe(0);
  expect(automatedRecording()).toEqual(call);
});

test('an unknown Stop state leaves the recording alone; confirmed idle releases ownership', async () => {
  mount();
  await setLabsFeature('meetingAutomation', true);
  beginAutomatedRecording(call);
  readState = async () => ({ is_recording: 'false' });
  emit('meeting-ended', call);
  await flush();
  expect(stops).toBe(0);
  expect(automatedRecording()).toEqual(call);
  expect(error).toHaveBeenCalledTimes(1);
  readState = async () => ({ is_recording: false });
  emit('meeting-ended', call);
  await flush();
  expect(stops).toBe(0);
  expect(automatedRecording()).toBeNull();
});

test('a routed Stop is single-use, respects the current owner, and leaves manual Stop available', async () => {
  const navigate = mock((_href: string) => {});
  window.location.pathname = '/settings';
  dispose = listenForMeetings(navigate);
  await setLabsFeature('meetingAutomation', true);
  readState = async () => ({ is_recording: true });
  for (const reason of ['owned', 'replaced', 'disabled', 'expired']) {
    beginAutomatedRecording(call);
    emit('meeting-ended', call);
    await flush();
    expect(navigate).toHaveBeenLastCalledWith('/');
    if (reason === 'replaced') beginAutomatedRecording(call);
    if (reason === 'disabled') await setLabsFeature('meetingAutomation', false);
    if (reason === 'expired') setSystemTime(Date.now() + 65_000);
    window.location.pathname = '/';
    expect(takeRecordingStop()).toBe(reason === 'owned');
    expect(takeRecordingStop()).toBe(false);
    window.location.pathname = '/settings';
    await setLabsFeature('meetingAutomation', true);
  }
  expect(navigate).toHaveBeenCalledTimes(4);
  requestRecordingStop(navigate);
  window.location.pathname = '/';
  expect(takeRecordingStop()).toBe(true);
  expect(takeRecordingStop()).toBe(false);
  requestRecordingStop(navigate);
  expect(stops).toBe(1);
  expect(takeRecordingStop()).toBe(false);
});
