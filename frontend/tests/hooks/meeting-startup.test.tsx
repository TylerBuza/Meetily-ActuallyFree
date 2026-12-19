import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

// Keep the actual layout, crash and recording notices, config, recorder, tray
// and meeting listeners. Replace desktop IPC and unrelated shell surfaces.
const empty = () => null;
const pass = ({ children }: any) => <>{children}</>;
const newRouter = () => ({ push: mock((_href: string) => {}) });
let router = newRouter();
const reload = mock(() => {});
const prompts: string[] = [];
const commands: string[] = [];
const starts: unknown[] = [];
const listeners = new Map<string, Set<(event: { payload: any }) => void>>();
const timers = new Map<number, { delay: number; run: () => void }>();
const devices = { preferred_mic_device: 'USB (input)', preferred_system_device: 'Desk (output)' };
const report = { reportId: 'fixture', crashType: 'unexpected_exit', detectedAt: '', appVersion: 'test' };
let setup: () => Promise<{ completed: boolean }>;
let checkReport: () => Promise<unknown>;
let dismissReport: () => Promise<void>;
let readDevices: () => Promise<unknown>;
let readNotice: () => Promise<boolean>;
let startDelay: Promise<void> | undefined;
let stopDelay: Promise<void> | undefined;
let monitoring: boolean;
let alerted: boolean;
let tray: boolean;
let timerId = 0;

// Like the native tracker: one successful emit consumes this ongoing
// meeting's alert even if the main WebView has no listener at that instant.
function scan() {
  if (!monitoring || alerted) return;
  alerted = true;
  for (const handler of listeners.get('meeting-detected') ?? []) {
    handler({ payload: { app: 'Fixture', process: 'fixture.exe', active_media: true, notify: true } });
  }
}

mock.module('@tauri-apps/api/event', () => ({
  listen: async (name: string, fn: (event: { payload: any }) => void) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)!.add(fn);
    return () => listeners.get(name)?.delete(fn);
  },
}));
mock.module('@tauri-apps/api/core', () => ({ invoke: async (name: string, args: any) => {
  commands.push(name);
  switch (name) {
    case 'get_onboarding_status': return setup();
    case 'get_pending_crash_report': return checkReport();
    case 'dismiss_pending_crash_report': return dismissReport();
    case 'get_ollama_models': return [];
    // The mount and automation checks see idle. Hold unrelated live polls.
    case 'get_recording_state': return starts.length ? new Promise(() => {}) : { is_recording: false, is_paused: false };
    case 'get_recording_preferences': return readDevices();
    case 'start_meeting_detection': await startDelay; monitoring = true; return;
    case 'stop_meeting_detection': await stopDelay; monitoring = false; return;
    case 'take_tray_recording_start': {
      const value = tray;
      tray = false;
      return value;
    }
    case 'parakeet_has_available_models':
    case 'parakeet_is_model_loaded': return true;
    case 'start_recording_with_devices_and_meeting': starts.push(args); return;
  }
} }));
mock.module('@tauri-apps/api/window', () => ({ getCurrentWindow: () => { throw new Error('fixture'); } }));
mock.module('@tauri-apps/plugin-dialog', () => ({ save: empty }));
mock.module('@tauri-apps/plugin-store', () => ({ load: async () => ({ get: () => readNotice() }) }));
mock.module('next/navigation', () => ({ useRouter: () => router, usePathname: () => window.location.pathname }));
mock.module('next/dynamic', () => ({ default: () => (props: any) => {
  if (props.report) return <CrashReportDialog {...props} />;
  if (props.onComplete) return <button onClick={props.onComplete}>Finish setup</button>;
  return props.children ?? null;
} }));
mock.module('sonner', () => ({
  Toaster: empty,
  toast: Object.assign((title: string) => prompts.push(title), { error: empty, warning: empty }),
}));
mock.module('@/lib/analytics', () => ({ default: { trackButtonClick: empty } }));
mock.module('@/lib/recordingNotification', () => ({ showRecordingNotification: empty }));
mock.module('@/lib/groups', () => ({ readPendingGroup: empty, writePendingGroup: empty }));
mock.module('@/lib/live-session', () => ({ automaticTitle: () => 'fixture', beginLiveSession: empty }));
mock.module('@/lib/app-theme', () => ({
  useAppTheme: () => ['dark'], themeInfo: () => ({ dark: true }), applyAppTheme: empty, getSavedAppTheme: empty,
  THEME_BOOT_SCRIPT: '',
}));
mock.module('@/lib/window-chrome', () => ({ CHROME_BOOT_SCRIPT: '' }));
mock.module('@/components/AnalyticsProvider', () => ({ default: pass }));
mock.module('@/components/Sidebar/SidebarProvider', () => ({
  SidebarProvider: pass, useSidebar: () => ({ meetings: [], setIsMeetingActive: empty }),
}));
mock.module('@/contexts/TranscriptContext', () => ({
  TranscriptProvider: pass, useTranscripts: () => ({ clearTranscripts: empty, setMeetingTitle: empty }),
}));
for (const name of ['OllamaDownload', 'Onboarding', 'OptionalModelDownloads', 'Workspace', 'ImportDialog']) {
  mock.module(`@/contexts/${name}Context`, () => ({ [`${name}Provider`]: pass }));
}
mock.module('@/contexts/RecordingPostProcessingProvider', () => ({ RecordingPostProcessingProvider: pass }));
mock.module('@/components/shared/DownloadProgressToast', () => ({ DownloadProgressToastProvider: empty }));
mock.module('@/components/UpdateCheckProvider', () => ({ UpdateCheckProvider: pass }));
mock.module('@/components/AppTooltipGuard', () => ({ AppTooltipGuard: empty }));
mock.module('@/components/ui/tooltip', () => ({ TooltipProvider: pass }));
mock.module('@/components/RouteWarmup', () => ({ RouteWarmup: empty }));
mock.module('@/components/recording/RecordingPill', () => ({ RecordingPill: empty }));
mock.module('@/components/groups/GroupEditor', () => ({ GroupEditorHost: empty }));
mock.module('@/components/ui/dialog', () => ({
  Dialog: pass, DialogTitle: pass, DialogDescription: pass, DialogHeader: pass, DialogContent: pass,
}));
mock.module('@/components/ui/checkbox', () => ({ Checkbox: empty }));
mock.module('@/components/ui/button', () => ({ Button: (props: any) => <button {...props} /> }));

const { default: CrashReportDialog } = await import('../../src/components/CrashReportDialog');
const { default: Layout } = await import('../../src/app/layout');
const { useRecordingStart } = await import('../../src/hooks/useRecordingStart');
const { useRecordingState } = await import('../../src/contexts/RecordingStateContext');
const { useConfig } = await import('../../src/contexts/ConfigContext');
const { cancelRecordingLaunch } = await import('../../src/lib/recording-launch');
const { saveLabsPreferences, defaultLabsPreferences } = await import('../../src/lib/labs');

function Recorder() {
  const { handleRecordingStart } = useRecordingStart();
  const { canStart } = useRecordingState();
  const { selectDevice } = useConfig();
  return <>
    <button disabled={!canStart} onClick={handleRecordingStart}>Manual</button>
    <button onClick={() => selectDevice('SystemAudio', 'default')}>Use default</button>
  </>;
}

let root: ReactTestRenderer;
const app = () => <Layout><Recorder /></Layout>;
const mount = () => act(async () => { root = create(app()); });
const unmount = () => act(async () => { root.unmount(); });
const button = (text: string) => root.root.findAllByType('button').find(b => b.children.includes(text))?.props;
const click = (text: string) => act(async () => { void button(text)!.onClick(); });
const count = (command: string) => commands.filter(name => name === command).length;
const enableAutomation = () => saveLabsPreferences({ ...defaultLabsPreferences, meetingAutomation: true });
const expire = () => act(async () => {
  for (const [id, { delay, run }] of [...timers]) {
    expect(delay).toBe(8000);
    timers.delete(id);
    run();
  }
});
beforeEach(() => {
  for (const key of ['localStorage', 'sessionStorage']) {
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, key, { configurable: true, value: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    } });
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), {
    location: Object.assign(new URL('http://fixture.test/'), { reload }),
    localStorage, sessionStorage,
    setTimeout: (run: () => void, delay: number) => { timers.set(++timerId, { run, delay }); return timerId; },
    clearTimeout: (id: number) => timers.delete(id),
  }) });
  commands.length = prompts.length = starts.length = 0;
  listeners.clear();
  timers.clear();
  reload.mockClear();
  router = newRouter();
  setup = async () => ({ completed: true });
  checkReport = async () => null;
  dismissReport = async () => {};
  readNotice = async () => true;
  readDevices = async () => devices;
  startDelay = stopDelay = undefined;
  tray = monitoring = alerted = false;
});
afterEach(async () => {
  await unmount();
  cancelRecordingLaunch();
  expect(timers.size).toBe(0);
  expect(listeners.get('meeting-detected')?.size ?? 0).toBe(0);
  expect(monitoring).toBe(false);
});

test('a delayed crash dialog cannot spend the first alert even with remembered acknowledgement', async () => {
  const check = Promise.withResolvers<unknown>();
  const dismissal = Promise.withResolvers<void>();
  checkReport = () => check.promise;
  dismissReport = () => dismissal.promise;
  await mount();
  const beforeReport = commands.slice();
  await act(async () => check.resolve(report));
  await act(async () => scan());
  await click('Ignore');
  await act(async () => scan());
  expect(alerted).toBe(false);
  expect(beforeReport).toEqual(['get_onboarding_status', 'get_pending_crash_report']);
  expect(button('Manual')).toBeUndefined();
  await act(async () => dismissal.resolve());
  await act(async () => scan());
  await act(async () => { root.update(app()); scan(); });
  expect(count('start_meeting_detection')).toBe(1);
  expect(count('show_simple_notification')).toBe(1);
  expect(prompts).toEqual(['Fixture meeting detected']);
  expect(starts).toEqual([]);
});

test('a rejected report check continues through explicit acknowledgement, including a pending tray click', async () => {
  const check = Promise.withResolvers<unknown>();
  const notice = Promise.withResolvers<boolean>();
  checkReport = () => check.promise;
  readNotice = () => notice.promise;
  tray = true;
  await mount();
  expect(button('Manual')).toBeUndefined();
  await act(async () => check.reject(new Error('fixture')));
  expect(button('Manual')?.disabled).toBe(true);
  await click('Manual'); // Even invoking the disabled control cannot claim Start.
  await act(async () => notice.resolve(false));
  expect(monitoring).toBe(false);
  expect(starts).toEqual([]);
  expect(count('take_tray_recording_start')).toBe(0);
  await click('I understand');
  expect(count('start_meeting_detection')).toBe(1);
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ micDeviceName: 'USB (input)', systemDeviceName: 'Desk (output)' });
});

test('a slow report leaves Retry available; an obsolete result cannot replace the running shell', async () => {
  const stale = Promise.withResolvers<unknown>();
  checkReport = () => stale.promise;
  await mount();
  await expire();
  expect(button('Retry')).toBeDefined();
  expect(monitoring).toBe(false);
  checkReport = async () => null;
  await click('Retry');
  await act(async () => stale.resolve(report));
  expect(button('Ignore')).toBeUndefined();
  expect(count('start_meeting_detection')).toBe(1);
  expect(listeners.get('meeting-detected')?.size).toBe(1);
});

test('setup completion leaves startup to the reloaded document and the minibar never subscribes', async () => {
  setup = async () => ({ completed: false });
  await mount();
  await click('Finish setup');
  expect(reload).toHaveBeenCalledTimes(1);
  expect(count('get_pending_crash_report')).toBe(0);
  expect(count('start_meeting_detection')).toBe(0);
  await unmount();
  setup = async () => ({ completed: true });
  window.location.pathname = '/minibar';
  await act(async () => { root = create(<Layout>Compact bar</Layout>); });
  expect(count('start_meeting_detection')).toBe(0);
  await unmount();
  window.location.pathname = '/';
  await mount();
  expect(count('start_meeting_detection')).toBe(1);
});

test('automatic Start uses the saved mic and a deliberate output default chosen during hydration', async () => {
  enableAutomation();
  const hydration = Promise.withResolvers<unknown>();
  readDevices = () => hydration.promise;
  await mount();
  await click('Use default');
  await act(async () => scan());
  expect(starts).toEqual([]);
  expect(alerted).toBe(false);
  expect(button('Manual')?.disabled).toBe(true);
  await act(async () => hydration.resolve(devices));
  await act(async () => scan());
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ micDeviceName: 'USB (input)', systemDeviceName: null });
  expect(prompts).toEqual(['Recording your Fixture call']);
});

test('a new router instance during the first call handoff keeps the launch until the recorder mounts', async () => {
  enableAutomation();
  window.location.pathname = '/settings';
  await act(async () => { root = create(<Layout>Settings</Layout>); });
  await act(async () => scan());
  expect(router.push).toHaveBeenCalledTimes(1);
  window.location.href = new URL(router.push.mock.calls[0][0], window.location.href).href;
  router = newRouter();
  await act(async () => root.update(<Layout>Loading recorder</Layout>));
  expect(starts).toHaveLength(0);
  await act(async () => root.update(app()));
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ micDeviceName: 'USB (input)', systemDeviceName: 'Desk (output)' });
  expect(count('take_tray_recording_start')).toBe(1);
  expect(count('start_meeting_detection')).toBe(1);
  expect(count('stop_meeting_detection')).toBe(0);
});

test('failed setup stays retryable; a slow report can still arrive before Retry is used', async () => {
  setup = async () => { throw new Error('fixture'); };
  await mount();
  expect(count('get_pending_crash_report')).toBe(0);
  expect(button('Manual')).toBeUndefined();
  const check = Promise.withResolvers<unknown>();
  setup = async () => ({ completed: true });
  checkReport = () => check.promise;
  await click('Retry');
  await expire();
  expect(button('Retry')).toBeDefined();
  await act(async () => check.resolve(report));
  expect(button('Retry')).toBeUndefined();
  expect(count('get_recording_preferences')).toBe(0);
  expect(count('start_meeting_detection')).toBe(0);
  dismissReport = async () => { throw new Error('fixture'); };
  await click('Ignore');
  expect(count('start_meeting_detection')).toBe(1);
  expect(button('Manual')?.disabled).toBe(false);
});

test('a slow notice requires explicit acknowledgement even if a remembered answer arrives later', async () => {
  const notice = Promise.withResolvers<boolean>();
  readNotice = () => notice.promise;
  await mount();
  await expire();
  await act(async () => notice.resolve(true));
  expect(button('I understand')).toBeDefined();
  expect(monitoring).toBe(false);
  expect(button('Manual')?.disabled).toBe(true);
  await click('I understand');
  expect(monitoring).toBe(true);
  expect(button('Manual')?.disabled).toBe(false);
});

test('a missing, rejected or slow device read never implies defaults; retry admits two explicit defaults', async () => {
  enableAutomation();
  const stale = Promise.withResolvers<unknown>();
  readDevices = () => stale.promise;
  await mount();
  await expire();
  expect(button('Retry')).toBeDefined();
  readDevices = async () => { throw new Error('fixture'); };
  await click('Retry');
  await act(async () => stale.resolve(devices));
  await click('Manual');
  expect(starts).toEqual([]);
  expect(monitoring).toBe(false);
  readDevices = async () => ({ preferred_mic_device: null });
  await click('Retry');
  await act(async () => scan());
  expect(button('Manual')?.disabled).toBe(true);
  expect(alerted).toBe(false);
  readDevices = async () => ({ preferred_mic_device: null, preferred_system_device: null });
  await click('Retry');
  await act(async () => scan());
  expect(count('start_meeting_detection')).toBe(1);
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ micDeviceName: null, systemDeviceName: null });
  expect(timers.size).toBe(0);
});

test('reload during the report check invalidates the old reply and the new document checks its own notice', async () => {
  const old = Promise.withResolvers<unknown>();
  checkReport = () => old.promise;
  await mount();
  await unmount();
  checkReport = async () => null;
  readNotice = async () => false;
  await mount();
  await act(async () => old.resolve(report));
  expect(count('get_pending_crash_report')).toBe(2);
  expect(button('Ignore')).toBeUndefined();
  expect(count('start_meeting_detection')).toBe(0);
  await click('I understand');
  await act(async () => scan());
  expect(count('start_meeting_detection')).toBe(1);
  expect(prompts).toEqual(['Fixture meeting detected']);
});

test('an obsolete setup read cannot launch another crash check after reload', async () => {
  const old = Promise.withResolvers<{ completed: boolean }>();
  setup = () => old.promise;
  await mount();
  await unmount();
  setup = async () => ({ completed: true });
  await mount();
  await act(async () => old.resolve({ completed: true }));
  expect(count('get_pending_crash_report')).toBe(1);
  expect(count('start_meeting_detection')).toBe(1);
});

test('replacing the main tree in the same layout cannot reuse old consent or devices', async () => {
  await mount();
  window.location.pathname = '/minibar';
  await act(async () => root.update(<Layout>Compact bar</Layout>));
  expect(monitoring).toBe(false);
  const check = Promise.withResolvers<unknown>();
  checkReport = () => check.promise;
  readNotice = async () => false;
  window.location.pathname = '/';
  await act(async () => root.update(app()));
  expect(count('start_meeting_detection')).toBe(1);
  expect(button('Manual')).toBeUndefined();
  await act(async () => check.resolve(report));
  await click('Ignore');
  expect(monitoring).toBe(false);
  await click('I understand');
  expect(count('get_recording_preferences')).toBe(2);
  expect(count('start_meeting_detection')).toBe(2);
});

test('late dismissal from a previous shell cannot reopen a resolved report over the new recorder', async () => {
  const late = Promise.withResolvers<void>();
  checkReport = async () => report;
  dismissReport = () => late.promise;
  await mount();
  await click('Ignore');
  window.location.pathname = '/minibar';
  await act(async () => root.update(<Layout>Compact bar</Layout>));
  window.location.pathname = '/';
  dismissReport = async () => {};
  await act(async () => root.update(app()));
  await click('Ignore');
  expect(monitoring).toBe(true);
  await act(async () => late.resolve());
  expect(button('Ignore')).toBeUndefined();
  expect(count('stop_meeting_detection')).toBe(0);
});

test('unmount suspends polling; the next shell checks again without repeating a delivered call', async () => {
  await mount();
  await unmount();
  await act(async () => scan());
  expect(alerted).toBe(false);
  const check = Promise.withResolvers<unknown>();
  checkReport = () => check.promise;
  await mount();
  expect(monitoring).toBe(false);
  await act(async () => check.resolve(null));
  await act(async () => scan());
  await unmount();
  await mount();
  await act(async () => scan());
  expect(prompts).toEqual(['Fixture meeting detected']);
  expect(listeners.get('meeting-detected')?.size).toBe(1);
});

test('a late native activation cannot resume polling after the listeners leave', async () => {
  const late = Promise.withResolvers<void>();
  startDelay = late.promise;
  await mount();
  expect(count('start_meeting_detection')).toBe(1);
  await unmount();
  expect(count('stop_meeting_detection')).toBe(1);
  await act(async () => late.resolve());
  expect(monitoring).toBe(false);
  expect(listeners.get('meeting-detected')?.size).toBe(0);
});

test('a late suspension cannot silence the next ready listener', async () => {
  await mount();
  const late = Promise.withResolvers<void>();
  stopDelay = late.promise;
  await unmount();
  await mount();
  await act(async () => late.resolve());
  await act(async () => scan());
  expect(prompts).toEqual(['Fixture meeting detected']);
  expect(listeners.get('meeting-detected')?.size).toBe(1);
});
