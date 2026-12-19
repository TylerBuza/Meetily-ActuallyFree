import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test';
import type { MeetingMetadata, StoredTranscript } from '@/services/indexedDBService';
import { LOCALE_STORAGE_KEY, type Locale } from '@/i18n/locales';

// Keep the actual layout, home page, crash/notice/recovery dialogs, providers,
// Start and meeting listeners. Replace desktop IPC, storage and unrelated UI.
const empty = () => null;
const pass = ({ children }: any) => <>{children}</>;
const newRouter = () => ({ push: mock((_href: string) => {}) });
let router = newRouter();
const reload = mock(() => {});
const prompts: string[] = [];
const errors: string[] = [];
const commands: string[] = [];
const starts: unknown[] = [];
const recovered: unknown[] = [];
const markSaved = mock(async (_id: string) => {});
const pruneOld = mock(async (_days: number) => 0);
const startedAt = Date.parse('2026-12-01T12:00:00Z');
let interrupted: MeetingMetadata | undefined;
const listMeetings = mock(async () => interrupted ? [interrupted] : []);
const idle = { is_recording: false, is_paused: false, is_active: false, recovery_epoch: 4 as number | null };
let nativeState: typeof idle;
let saveReady: Promise<void> | undefined;
let runtimeReady: Promise<void> | undefined;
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

function interruptMeeting() {
  // The last update is one minute inside the seven-day retention window.
  setSystemTime(startedAt + 7 * 86_400_000);
  interrupted = {
    meetingId: 'interrupted', title: 'Interrupted fixture', startTime: startedAt,
    lastUpdated: startedAt + 60_000, transcriptCount: 1, savedToSQLite: false,
  };
}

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
    case 'api_next_auto_export': return { state: 'idle' };
    // Hold unrelated live polls after Start.
    case 'get_recording_state': return starts.length ? new Promise(() => {}) : { ...nativeState };
    case 'api_save_transcript': recovered.push(args); await saveReady; return { meeting_id: 'restored' };
    case 'check_transcription_runtime': return runtimeReady;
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
  toast: Object.assign((title: string) => prompts.push(title), {
    error: (title: string) => errors.push(title), warning: empty, success: empty,
  }),
}));
mock.module('@/lib/analytics', () => ({ default: { trackButtonClick: empty, trackPageView: empty } }));
mock.module('@/services/indexedDBService', () => ({ indexedDBService: {
  deleteOldMeetings: pruneOld, deleteSavedMeetings: empty, getAllMeetings: listMeetings,
  getMeetingMetadata: async () => interrupted,
  getTranscripts: async (meetingId: string): Promise<StoredTranscript[]> => [{
    id: 1, meetingId, text: 'Fixture preview', sequenceId: 0, source: 'You', confidence: 1,
    audio_start_time: 1.5, audio_end_time: 2.5, timestamp: new Date(startedAt + 1500).toISOString(),
    storedAt: startedAt + 60_000,
  }],
  markMeetingSaved: markSaved,
} }));
mock.module('@/lib/workspace-api', () => ({ announceChange: empty }));
mock.module('framer-motion', () => ({ AnimatePresence: pass, motion: { div: pass } }));
mock.module('@/hooks/usePermissionCheck', () => ({ usePermissionCheck: () => ({ hasMicrophone: true }) }));
mock.module('@/hooks/useRecordingStop', () => ({ useRecordingStop: () => ({}) }));
mock.module('@/app/_components/SettingsModal', () => ({ SettingsModals: empty }));
mock.module('@/components/home/HomeDashboard', () => ({ HomeDashboard: empty }));
mock.module('@/components/recording/LiveSession', () => ({ LiveSession: empty }));
mock.module('@/components/RecordingControls', () => ({ RecordingControls: Controls }));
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
  SidebarProvider: pass, useSidebar: () => ({ meetings: [], setIsMeetingActive: empty, refetchMeetings: empty }),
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
  Dialog: ({ open, children }: any) => open ? children : null, DialogTitle: pass,
  DialogDescription: pass, DialogHeader: pass, DialogContent: pass, DialogFooter: pass,
}));
mock.module('@/components/ui/confirm-dialog', () => ({ ConfirmDialog: empty }));
mock.module('@/components/ui/scroll-area', () => ({ ScrollArea: pass }));
mock.module('@/components/ui/checkbox', () => ({ Checkbox: empty }));
mock.module('@/components/ui/button', () => ({ Button: (props: any) => <button {...props} /> }));

const { default: CrashReportDialog } = await import('../../src/components/CrashReportDialog');
const { default: Layout } = await import('../../src/app/layout');
const { default: Home } = await import('../../src/app/page');
const { useRecordingState } = await import('../../src/contexts/RecordingStateContext');
const { useConfig } = await import('../../src/contexts/ConfigContext');
const { cancelRecordingLaunch } = await import('../../src/lib/recording-launch');
const { saveLabsPreferences, defaultLabsPreferences } = await import('../../src/lib/labs');

function Controls({ onRecordingStart }: { onRecordingStart: () => void }) {
  const { canStart } = useRecordingState();
  const { selectDevice } = useConfig();
  return <>
    <button disabled={!canStart} onClick={onRecordingStart}>Manual</button>
    <button onClick={() => selectDevice('SystemAudio', 'default')}>Use default</button>
  </>;
}

let root: ReactTestRenderer;
const app = () => <Layout><Home /></Layout>;
const mount = () => act(async () => { root = create(app()); });
const unmount = () => act(async () => { root.unmount(); });
const button = (text: string) => root.root.findAllByType('button').find(b => b.children.includes(text))?.props;
const click = (text: string) => act(async () => { void button(text)!.onClick(); });
const switchWindow = (locale: Locale) => act(async () => {
  localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  window.dispatchEvent(Object.assign(new Event('storage'), {
    key: LOCALE_STORAGE_KEY, newValue: locale, storageArea: localStorage,
  }));
});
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
  commands.length = prompts.length = errors.length = starts.length = recovered.length = 0;
  interrupted = undefined;
  nativeState = { ...idle };
  runtimeReady = saveReady = undefined;
  markSaved.mockClear();
  pruneOld.mockClear();
  listMeetings.mockClear();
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
  setSystemTime();
  cancelRecordingLaunch();
  expect(timers.size).toBe(0);
  expect(listeners.get('meeting-detected')?.size ?? 0).toBe(0);
  expect(listeners.get('auto-export-changed')?.size ?? 0).toBe(0);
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

test('switching at startup, consent and device retry preserves the recovery gate and each native owner', async () => {
  interruptMeeting();
  const stale = Promise.withResolvers<unknown>();
  const notice = Promise.withResolvers<boolean>();
  checkReport = () => stale.promise;
  readNotice = () => notice.promise;
  readDevices = async () => { throw new Error('fixture'); };
  await mount();
  await expire();
  await click('简体中文');
  expect(JSON.stringify(root.toJSON())).toContain('检查初始设置的时间比预期更长');
  expect(commands).toEqual(['get_onboarding_status', 'get_pending_crash_report']);
  checkReport = async () => report;
  await click('重试');
  await act(async () => stale.resolve(null));
  expect(button('忽略')).toBeDefined();
  await click('English');
  expect(count('get_recording_preferences')).toBe(0);
  expect(count('api_next_auto_export')).toBe(0);
  await click('Ignore');
  await expire();
  await click('简体中文');
  await act(async () => notice.resolve(true));
  expect(button('我已知晓')).toBeDefined();
  expect(listMeetings).not.toHaveBeenCalled();
  expect(count('get_recording_preferences')).toBe(1);
  expect(count('take_tray_recording_start')).toBe(0);
  expect(count('start_meeting_detection')).toBe(0);
  await click('我已知晓');
  expect(button('恢复')?.disabled).toBe(false);
  expect(button('Manual')?.disabled).toBe(true);
  expect(JSON.stringify(root.toJSON())).toContain('音频设置不可用');
  const before = commands.slice();
  await switchWindow('en');
  expect(button('Recover')?.disabled).toBe(false);
  await switchWindow('zh-CN');
  expect(commands).toEqual(before);
  await click('恢复');
  expect(recovered).toMatchObject([{ meetingTitle: 'Interrupted fixture', transcripts: [{ text: 'Fixture preview', speaker: 'You' }] }]);
  readDevices = async () => devices;
  await click('重试');
  expect(button('Manual')?.disabled).toBe(false);
  await switchWindow('en');
  await switchWindow('zh-CN');
  expect(listMeetings).toHaveBeenCalledTimes(1);
  expect(count('get_recording_preferences')).toBe(2);
  expect(count('take_tray_recording_start')).toBe(1);
  expect(count('start_meeting_detection')).toBe(1);
  expect(count('stop_meeting_detection')).toBe(0);
  expect(count('api_next_auto_export')).toBe(1);
  expect(listeners.get('meeting-detected')?.size).toBe(1);
  expect(starts).toEqual([]);
});

test('setup completion leaves startup to the reloaded document and the minibar never subscribes', async () => {
  setup = async () => ({ completed: false });
  await mount();
  await click('Finish setup');
  expect(count('api_next_auto_export')).toBe(0);
  expect(reload).toHaveBeenCalledTimes(1);
  expect(count('get_pending_crash_report')).toBe(0);
  expect(count('start_meeting_detection')).toBe(0);
  await unmount();
  setup = async () => ({ completed: true });
  window.location.pathname = '/minibar';
  await act(async () => { root = create(<Layout>Compact bar</Layout>); });
  expect(count('api_next_auto_export')).toBe(0);
  expect(count('start_meeting_detection')).toBe(0);
  expect(count('api_next_auto_export')).toBe(0);
  await unmount();
  window.location.pathname = '/';
  await mount();
  expect(count('start_meeting_detection')).toBe(1);
  expect(count('api_next_auto_export')).toBe(1);
  expect(errors).toEqual([]);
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

test('idle recovery previews and saves an interrupted transcript despite persistent device errors', async () => {
  interruptMeeting();
  enableAutomation();
  tray = true;
  readDevices = async () => { throw new Error('fixture device read failed'); };
  await mount();
  expect(button('Retry')).toBeDefined();
  expect(button('Manual')?.disabled).toBe(true);
  await click('Manual');
  await act(async () => scan());
  expect(pruneOld.mock.calls).toEqual([[7]]);
  expect(listMeetings).toHaveBeenCalledTimes(1);
  expect(button('Recover')?.disabled).toBe(false);
  expect(JSON.stringify(root.toJSON())).toContain('Fixture preview');
  await click('Recover');
  expect(recovered).toMatchObject([{
    meetingTitle: 'Interrupted fixture', folderPath: null, recordingStartedAt: '2026-12-01T12:00:00.000Z',
    transcripts: [{
      text: 'Fixture preview', speaker: 'You', timestamp: '2026-12-01T12:00:01.500Z',
      audio_start_time: 1.5, audio_end_time: 2.5,
    }],
  }]);
  expect(markSaved.mock.calls).toEqual([['interrupted']]);
  expect(button('Recover')).toBeUndefined();
  await click('Retry');
  expect(listMeetings).toHaveBeenCalledTimes(1);
  expect(button('Manual')?.disabled).toBe(true);
  expect(count('take_tray_recording_start')).toBe(0);
  expect(count('start_meeting_detection')).toBe(0);
  expect(starts).toEqual([]);
});

test('recovery waits its turn after the crash dialog and notice, even if device settings fail', async () => {
  interruptMeeting();
  const notice = Promise.withResolvers<boolean>();
  checkReport = async () => report;
  readNotice = () => notice.promise;
  readDevices = async () => ({ preferred_mic_device: null });
  await mount();
  expect(button('Ignore')).toBeDefined();
  expect(listMeetings).not.toHaveBeenCalled();
  await click('Ignore');
  expect(listMeetings).not.toHaveBeenCalled();
  await act(async () => notice.resolve(false));
  expect(pruneOld).not.toHaveBeenCalled();
  expect(sessionStorage.getItem('recovery_dialog_shown')).toBeNull();
  expect(button('Recover')).toBeUndefined();
  await click('I understand');
  expect(button('Recover')?.disabled).toBe(false);
  expect(sessionStorage.getItem('recovery_dialog_shown')).toBe('true');
  expect(button('Manual')?.disabled).toBe(true);
  expect(monitoring).toBe(false);
});

test('late device selection allows Start without restarting or invalidating an idle recovery', async () => {
  interruptMeeting();
  const selection = Promise.withResolvers<unknown>();
  const save = Promise.withResolvers<void>();
  readDevices = () => selection.promise;
  saveReady = save.promise;
  await mount();
  expect(button('Manual')?.disabled).toBe(true);
  expect(button('Recover')?.disabled).toBe(false);
  await click('Recover');
  expect(recovered).toHaveLength(1);
  await act(async () => selection.resolve(devices));
  expect(button('Manual')?.disabled).toBe(false);
  expect(button('Recover')?.disabled).toBe(true);
  expect(listMeetings).toHaveBeenCalledTimes(1);
  await act(async () => save.resolve());
  expect(markSaved.mock.calls).toEqual([['interrupted']]);
  expect(starts).toEqual([]);
});

test('tray preflight retires the recovery offer before native capture starts', async () => {
  interruptMeeting();
  const runtime = Promise.withResolvers<void>();
  runtimeReady = runtime.promise;
  await mount();
  const stale = button('Recover')!;
  expect(stale.disabled).toBe(false);
  tray = true;
  await act(async () => {
    for (const handler of listeners.get('request-recording-start') ?? []) handler({ payload: {} });
  });
  expect(count('check_transcription_runtime')).toBe(1);
  expect(starts).toEqual([]);
  expect(button('Recover')).toBeUndefined();
  await act(async () => { await stale.onClick(); });
  expect(recovered).toEqual([]);
  expect(markSaved).not.toHaveBeenCalled();
  await act(async () => runtime.resolve());
  expect(starts).toHaveLength(1);
  expect(listMeetings).toHaveBeenCalledTimes(1);
});

for (const [phase, snapshot] of [
  ['live', { is_recording: true, is_active: true }],
  ['paused', { is_recording: true, is_paused: true }],
  ['detached Stop', { recovery_epoch: null }],
] as const) {
  test(`a device error cannot expose transcripts during ${phase}`, async () => {
    interruptMeeting();
    nativeState = { ...idle, ...snapshot };
    readDevices = async () => { throw new Error('fixture'); };
    await mount();
    expect(button('Retry')).toBeDefined();
    expect(pruneOld).not.toHaveBeenCalled();
    expect(listMeetings).not.toHaveBeenCalled();
    expect(button('Recover')).toBeUndefined();
    expect(sessionStorage.getItem('recovery_dialog_shown')).toBeNull();
    expect(starts).toEqual([]);
  });
}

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
