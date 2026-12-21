import React from 'react';
import { act, create, ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n';

const prefs = new Map<string, string>();
const save = mock((key: string, value: string) => { prefs.set(key, value); });
const sync = mock(async (_language: string) => {});
const success = mock((_message: string) => {});
const error = mock(() => {});
let recording = { isRecording: false, isPaused: false, status: 'idle' };
let provider = 'localWhisper';
const readConfig = mock(async () => ({ provider, model: 'fixture' }));
const capture = mock(async () => {});
const setStatus = mock((_status: string, _message?: string) => {});
const commands: string[] = [];
const previousFolder = 'C:/Fixture/录音';
const chosenFolder = 'C:/Fixture/会议 {title}';
const selectFolder = mock(async (): Promise<string | null> => null);
const saveRecordingPreferences = mock(async (_args: unknown) => {});
const replace = mock((_path: string, _options: { scroll: boolean }) => {});
const session = new Map<string, string>();
const params = new URLSearchParams('section=transcription');
mock.module('next/navigation', () => ({
  useRouter: () => ({ replace }), usePathname: () => '/settings', useSearchParams: () => params,
}));
mock.module('sonner', () => ({ toast: { success, error } }));
mock.module('@tauri-apps/api/event', () => ({ listen: async () => () => {} }));
mock.module('@tauri-apps/api/core', () => ({ invoke: async (command: string, args: any) => {
  commands.push(command);
  if (command === 'set_language_preference') return sync(args.language);
  if (command === 'get_ollama_models') return [];
  if (command === 'get_recording_preferences') return { save_folder: previousFolder, save_recording: false };
  if (command === 'select_recording_folder') return selectFolder();
  if (command === 'set_recording_preferences') return saveRecordingPreferences(args);
  if (command.endsWith('_has_available_models') || command.endsWith('_is_model_loaded')) return true;
  return null;
} }));
mock.module('@/services/configService', () => ({ configService: {
  getTranscriptConfig: readConfig,
  getModelConfig: async () => null, getRecordingPreferences: async () => null,
} }));
mock.module('@/contexts/RecordingStateContext', () => ({
  useRecordingState: () => ({
    ...recording, setStatus, cancelPreflight: noop,
    claimStart: () => ({ isCurrent: () => true, release: noop, confirmStarted: noop }),
  }),
  RecordingStatus: { IDLE: 'idle', STARTING: 'starting', COMPLETED: 'completed', ERROR: 'error' },
}));
const noop = () => {};
mock.module('@/services/recordingService', () => ({ recordingService: { startRecordingWithDevices: capture } }));
mock.module('@/contexts/TranscriptContext', () => ({ useTranscripts: () => ({ clearTranscripts: noop, setMeetingTitle: noop }) }));
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => ({ meetings: [], setIsMeetingActive: noop }) }));
mock.module('@/lib/live-session', () => ({ automaticTitle: () => 'fixture', beginLiveSession: noop }));
mock.module('@/lib/meeting-automation', () => ({ beginAutomatedRecording: noop, endAutomatedRecording: noop }));
mock.module('@/lib/recordingNotification', () => ({ showRecordingNotification: noop }));
mock.module('@/lib/groups', () => ({ readPendingGroup: noop, writePendingGroup: noop }));
mock.module('@/contexts/ImportDialogContext', () => ({ useImportDialog: () => ({}) }));
mock.module('@/lib/analytics', () => ({ default: { track: async () => {}, trackButtonClick: async () => {} } }));
for (const name of ['AutoExportSettings', 'RecordingSettings', 'TranscriptSettings', 'DiarizationSettings',
  'SummaryModelSettings', 'MeetingDetectionSettings', 'OptionalModelDownloads', 'LocalStackStatus',
  'AboutSettings', 'LabsSettings']) {
  mock.module(`@/components/${name}`, () => ({ [name]: () => null }));
}
mock.module('@/components/recording/AppAudioSource', () => ({ AppAudioCard: () => null }));
const Select = ({ children }: any) => <>{children}</>;
const Item = ({ children }: any) => <>{children}</>;
mock.module('@/components/ui/select', () => ({
  Select, SelectTrigger: Item, SelectContent: Item, SelectItem: Item, SelectValue: () => null,
}));
const { ConfigProvider, useConfig } = await import('../../src/contexts/ConfigContext');
const { LanguageSelection } = await import('../../src/components/LanguageSelection');
const { default: Settings } = await import('../../src/app/settings/page');
const { useRecordingStart } = await import('../../src/hooks/useRecordingStart');
const { launchRecording } = await import('../../src/lib/recording-launch');
let config: ReturnType<typeof useConfig>;
let start: () => Promise<void>;
function Page() {
  config = useConfig();
  start = useRecordingStart().handleRecordingStart;
  return <Settings />;
}
const app = () => <ConfigProvider savedDevices={{ micDevice: null, systemDevice: null }}><Page /></ConfigProvider>;
let root: ReactTestRenderer;
// Compact Settings also has a section picker. Scope the assertions to Whisper.
const language = () => root.root.findByType(LanguageSelection);
const select = () => language().findByType(Select).props;
async function mount() {
  await act(async () => { root = create(app()); });
}
beforeEach(() => {
  params.set('section', 'transcription');
  Object.defineProperty(globalThis, 'window', { configurable: true,
    value: Object.assign(new EventTarget(), { location: new URL('http://fixture.test/') }) });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: (key: string) => session.get(key), removeItem: (key: string) => session.delete(key),
    setItem: (key: string, value: string) => session.set(key, value),
  } });
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => prefs.get(key) ?? null, setItem: save,
  } });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: {
    documentElement: {
      getAttribute: (key: string) => key === 'data-theme' || key === 'data-theme-preference'
        ? prefs.get('meetily_theme') ?? null : null,
      removeAttribute: noop, setAttribute: noop,
    },
  } });
  recording = { isRecording: false, isPaused: false, status: 'idle' };
  provider = 'localWhisper';
  prefs.clear();
  session.clear();
  commands.length = 0;
  for (const fn of [save, sync, success, error, capture, setStatus, readConfig, selectFolder, saveRecordingPreferences, replace]) fn.mockClear();
});
afterEach(() => { act(() => root.unmount()); });

test('idle Settings saves once, rehydrates Mandarin, and keeps Auto distinct from translation', async () => {
  await mount();
  expect(select().disabled).toBe(false);
  expect(sync.mock.calls).toEqual([['auto']]);
  const options = language().findAllByType(Item).filter(item => item.props.value);
  expect(options.slice(0, 4).map(item => [item.props.value, item.props.children[0]])).toEqual([
    ['auto', 'Auto Detect (Original Language)'], ['auto-translate', 'Auto Detect (Translate to English)'],
    ['en', 'English'], ['zh', 'Mandarin Chinese'],
  ]);
  await act(async () => select().onValueChange('zh'));
  expect(save.mock.calls).toEqual([['primaryLanguage', 'zh']]);
  expect(sync.mock.calls).toEqual([['auto'], ['zh']]);
  expect(success).toHaveBeenCalledTimes(1);
  act(() => root.unmount());
  provider = 'parakeet';
  await mount();
  expect(select().value).toBe('zh');
  expect(JSON.stringify(root.toJSON())).toContain('Live Parakeet does not use this setting');
  await config.ensureLanguageReady();
  expect(sync.mock.calls).toEqual([['auto'], ['zh'], ['zh']]);
});

test('IPC rejection preserves the saved choice and Start retries the last good language', async () => {
  prefs.set('primaryLanguage', 'en');
  await mount();
  sync.mockRejectedValueOnce(new Error('fixture'));
  await act(async () => select().onValueChange('zh'));
  expect(error).toHaveBeenCalledTimes(1);
  expect(success).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(select().value).toBe('en');
  await act(async () => config.ensureLanguageReady());
  expect(sync.mock.calls).toEqual([['en'], ['zh'], ['en']]);
});

test('failed storage rolls native Whisper back before the next start', async () => {
  prefs.set('primaryLanguage', 'en');
  await mount();
  save.mockImplementationOnce(() => { throw new Error('fixture quota'); });
  await act(async () => select().onValueChange('zh'));
  expect(sync.mock.calls).toEqual([['en'], ['zh'], ['en']]);
  expect(select().value).toBe('en');
  expect(prefs.get('primaryLanguage')).toBe('en');
  expect(error).toHaveBeenCalledTimes(1);
  expect(success).not.toHaveBeenCalled();
});

test('cold auto-start waits for saved Whisper and language IPC; manual retry recovers', async () => {
  window.location.pathname = '/settings';
  launchRecording(href => { window.location.href = new URL(href, window.location.href).href; });
  prefs.set('primaryLanguage', 'zh');
  let hydrate!: () => void;
  const delayed = new Promise<{ provider: string; model: string }>(resolve => {
    hydrate = () => resolve({ provider: 'localWhisper', model: 'fixture' });
  });
  readConfig.mockImplementationOnce(() => delayed).mockImplementationOnce(() => delayed);
  let reject!: (err: Error) => void;
  sync.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
  await mount();
  expect(select().disabled).toBe(true);
  expect(commands).toContain('check_transcription_runtime');
  expect(commands).not.toContain('parakeet_init');
  await act(async () => hydrate());
  expect(capture).not.toHaveBeenCalled();
  await act(async () => reject(new Error('fixture')));
  expect(capture).not.toHaveBeenCalled();
  expect(setStatus.mock.calls.at(-1)?.[0]).toBe('error');
  await act(async () => start());
  expect(sync.mock.calls).toEqual([['zh'], ['zh']]);
  expect(commands).toContain('whisper_init');
  expect(commands).not.toContain('parakeet_init');
  expect(commands).not.toContain('whisper_is_model_loaded');
  expect(commands).not.toContain('whisper_load_model');
  expect(capture).toHaveBeenCalledTimes(1);
});

test('tray start with saved Parakeet does not wait for Whisper IPC', async () => {
  provider = 'parakeet';
  let finish!: () => void;
  sync.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  await mount();
  await act(async () => launchRecording(noop, { tray: true }));
  expect(commands).toContain('parakeet_init');
  expect(commands).not.toContain('whisper_init');
  expect(commands).not.toContain('parakeet_is_model_loaded');
  expect(commands).not.toContain('parakeet_load_model');
  expect(capture).toHaveBeenCalledTimes(1);
  await act(async () => finish());
});

test('provider load error ends Start without guessing a model', async () => {
  await mount();
  readConfig.mockRejectedValueOnce(new Error('fixture config'));
  await act(async () => start());
  expect(setStatus.mock.calls.at(-1)?.[0]).toBe('error');
  expect(capture).not.toHaveBeenCalled();
  expect(commands).not.toContain('parakeet_init');
  expect(commands).not.toContain('whisper_init');
});

test('startup through final drain locks the control and setter, including paused and stale flags', async () => {
  await mount();
  for (const status of ['starting', 'recording', 'paused', 'stopping', 'processing', 'saving']) {
    recording = { status: status === 'paused' ? 'idle' : status, isRecording: false, isPaused: status === 'paused' };
    await act(async () => root.update(app()));
    expect(select().disabled).toBe(true);
    await select().onValueChange('zh');
    await expect(config.setSelectedLanguage('zh')).rejects.toThrow('Wait');
  }
  expect(save).not.toHaveBeenCalled();
  expect(sync).toHaveBeenCalledTimes(1);
  recording.status = 'completed';
  await act(async () => root.update(app()));
  expect(select().disabled).toBe(false);
});

test('General changes the interface during a recording without unlocking or syncing Whisper', async () => {
  params.set('section', 'general');
  Object.defineProperty(window, 'localStorage', { value: localStorage });
  prefs.set('primaryLanguage', 'zh');
  prefs.set('summaryLanguageDefault', 'ja');
  prefs.set('meetily_user_name', '林 {name} $&');
  prefs.set('meetily_theme', 'vanilla');
  recording = { status: 'recording', isRecording: true, isPaused: false };
  await act(async () => { root = create(<I18nProvider>{app()}</I18nProvider>); });
  expect(config.languageLocked).toBe(true);
  const initialCommands = commands.slice();
  const nameInput = () => root.root.findAllByType('input').find(node => node.props.type === 'text')!;
  const name = nameInput();
  for (const lang of ['zh-CN', 'en']) {
    await act(async () => root.root.findByProps({ role: 'radio', lang }).props.onClick());
    expect(prefs.get(LOCALE_STORAGE_KEY)).toBe(lang);
    expect(config.selectedLanguage).toBe('zh');
    expect(config.languageLocked).toBe(true);
    expect(prefs.get('summaryLanguageDefault')).toBe('ja');
    expect(root.root.findByType('h1').children).toEqual([lang === 'zh-CN' ? '设置' : 'Settings']);
    expect(root.root.findByType('h2').children).toEqual([lang === 'zh-CN' ? '通用' : 'General']);
    expect(nameInput()).toBe(name);
    expect(name.props.value).toBe('林 {name} $&');
    const theme = root.root.findByProps({ role: 'radiogroup', 'aria-label': lang === 'zh-CN' ? '主题' : 'Theme' });
    expect(theme.findAllByType('input').filter(node => node.props.checked).map(node => node.props.value)).toEqual(['vanilla']);
  }
  expect(commands).toEqual(initialCommands);
  expect(save.mock.calls).toEqual([[LOCALE_STORAGE_KEY, 'zh-CN'], [LOCALE_STORAGE_KEY, 'en']]);
  expect(sync).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
});

test('switching during a folder choice preserves the native path and independent capture preferences', async () => {
  params.set('section', 'general');
  Object.defineProperty(window, 'localStorage', { value: localStorage });
  const selection = Promise.withResolvers<string>();
  selectFolder.mockImplementationOnce(() => selection.promise);
  await act(async () => { root = create(<I18nProvider>{app()}</I18nProvider>); });
  const button = (label: string) => root.root.findAllByType('button').find(node => node.children.includes(label))!;
  act(() => { void button('Change Folder').props.onClick(); });
  await act(async () => root.root.findByProps({ role: 'radio', lang: 'zh-CN' }).props.onClick());
  expect(button('选择中…').props.disabled).toBe(true);
  expect(JSON.stringify(root.toJSON())).toContain(previousFolder);
  expect(saveRecordingPreferences).not.toHaveBeenCalled();
  await act(async () => selection.resolve(chosenFolder));
  expect(saveRecordingPreferences.mock.calls).toEqual([[{ preferences: { save_folder: chosenFolder, save_recording: false } }]]);
  expect(JSON.stringify(root.toJSON())).toContain(chosenFolder);
  expect(success.mock.calls).toEqual([['录制文件夹已更新']]);
  expect(selectFolder).toHaveBeenCalledTimes(1);
});

test('retrying a failed interface save during recording leaves the active Whisper choice alone', async () => {
  params.set('section', 'general');
  Object.defineProperty(window, 'localStorage', { value: localStorage });
  prefs.set('primaryLanguage', 'auto-translate');
  prefs.set('summaryLanguageDefault', 'zh-tw');
  prefs.set(LOCALE_STORAGE_KEY, 'zh-CN');
  recording = { status: 'recording', isRecording: true, isPaused: true };
  await act(async () => { root = create(<I18nProvider>{app()}</I18nProvider>); });
  const initialCommands = commands.slice();
  expect(root.root.findByProps({ role: 'radio', lang: 'zh-CN' }).props['aria-checked']).toBe(true);
  save.mockImplementationOnce(() => { throw new Error('storage full'); });
  const english = root.root.findByProps({ role: 'radio', lang: 'en' });
  await act(async () => english.props.onClick());
  expect(english.props['aria-checked']).toBe(true);
  expect(prefs.get(LOCALE_STORAGE_KEY)).toBe('zh-CN');
  const notice = root.root.findByProps({ role: 'status' });
  expect(notice.children[0]).toContain('only to this window');
  await act(async () => notice.findByType('button').props.onClick());
  expect(root.root.findAllByProps({ role: 'status' })).toHaveLength(0);
  expect(prefs.get(LOCALE_STORAGE_KEY)).toBe('en');
  expect(save.mock.calls).toEqual([[LOCALE_STORAGE_KEY, 'en'], [LOCALE_STORAGE_KEY, 'en']]);
  expect(config.selectedLanguage).toBe('auto-translate');
  expect(config.languageLocked).toBe(true);
  expect(prefs.get('primaryLanguage')).toBe('auto-translate');
  expect(prefs.get('summaryLanguageDefault')).toBe('zh-tw');
  expect(commands).toEqual(initialCommands);
  expect(sync).not.toHaveBeenCalled();
  expect(capture).not.toHaveBeenCalled();
});
