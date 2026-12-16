import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import type { NotesDraft } from '../../src/components/editor/NotesEditor';

// Run the production LivePanel → Stop → storageService and saved editor writer.
// The only delays that matter here are Markdown, the save reply and group filing.
const noop = () => {};
const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>;
const Editor = () => null;
const marked = mock(noop);
const warnings: any[] = [];
const dismissed = mock(noop);
const copied: string[] = [];
const writes: string[] = [];
const statuses: string[] = [];
const noopAsync = async () => {};
const session = new Map<string, string>();
const storage = {
  getItem: (key: string) => session.get(key) ?? null,
  setItem: (key: string, value: string) => session.set(key, value),
  removeItem: (key: string) => session.delete(key),
};
mock.module('next/navigation', () => ({ useRouter: () => ({ push: noop }) }));
mock.module('@tauri-apps/api/event', () => ({ listen: async () => noop }));
mock.module('@tauri-apps/plugin-store', () => ({ Store: { load: async () => ({ get: noop }) } }));
mock.module('sonner', () => ({ toast: {
  warning: (_: string, options: any) => warnings.push(options), error: noop, dismiss: dismissed, success: noop,
} }));
mock.module('@/lib/analytics', () => ({ default: {
  trackPageView: noop, trackMeetingCompleted: noop, trackMeetingDeleted: noop, getMeetingsCountToday: noop, updateMeetingCount: noop,
} }));
mock.module('@/lib/summary-language-preferences', () => ({
  applyPinnedSummaryLanguageToMeeting: async () => true, detectAndCacheSummaryLanguage: noop,
}));
mock.module('@/contexts/TranscriptContext', () => ({ useTranscripts: () => ({
  transcriptsRef: { current: [{ text: 'Synthetic transcript' }] }, markMeetingAsSaved: marked,
  clearTranscripts: noop, flushBuffer: noop,
}) }));
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => ({
  refetchMeetings: noopAsync, setCurrentMeeting: noop, setIsMeetingActive: noop,
}) }));
mock.module('@/contexts/RecordingStateContext', () => ({
  RecordingStatus: { STOPPING: 'stop', PROCESSING_TRANSCRIPTS: 'processing', SAVING: 'saving', COMPLETED: 'done', ERROR: 'error' },
  useRecordingState: () => ({ recordingDuration: 70, setStatus: (status: string) => statuses.push(status) }),
}));
mock.module('@/components/editor/NotesEditor', () => ({ NotesEditor: Editor }));
mock.module('@/components/ui/tabs', () => ({ Tabs: wrap, TabsContent: wrap, TabsList: noop, TabsTrigger: noop }));
mock.module('@/components/chat/ChatThread', () => ({ ChatThread: noop }));
mock.module('@/components/ui/tooltip', () => ({ Hint: wrap }));
mock.module('@/hooks/useUserName', () => ({ useUserName: () => 'Fixture' }));

const { LivePanel } = await import('../../src/components/recording/LivePanel');
const { useRecordingStop } = await import('../../src/hooks/useRecordingStop');
const { useMeetingNotes } = await import('../../src/hooks/meeting-details/useMeetingNotes');
const { beginLiveSession, readLiveNotes } = await import('../../src/lib/live-session');
const { onWorkspaceChange } = await import('../../src/lib/workspace-api');
const { writePendingGroup } = await import('../../src/lib/groups');
const { deleteMeetings } = await import('../../src/lib/meeting-actions');

const blocks = (text: string): NotesDraft['json'] => [{
  id: 'one', type: 'paragraph', children: [],
  props: { backgroundColor: 'default', textColor: 'default', textAlignment: 'left' },
  content: text ? [{ type: 'text', text, styles: {} }] : [],
}];
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(ok => { resolve = ok; });
  return { promise, resolve };
}
let handleStop: ReturnType<typeof useRecordingStop>['handleRecordingStop'];
let saved: ReturnType<typeof useMeetingNotes>;
function Provider() {
  handleStop = useRecordingStop().handleRecordingStop;
  return null;
}
function Saved() {
  saved = useMeetingNotes('created');
  return null;
}
const live = (isStopping = false) => (
  <LivePanel tab="notes" onTabChange={noop} speakers={[]} lines={[]} sessionKey="fixture"
    onIdentify={noop} onMarkMe={noop} onJumpTo={noop} isStopping={isStopping} />
);
let root: ReactTestRenderer;
const show = (page: React.ReactElement) => act(async () => root.update(<><Provider />{page}</>));
const type = (text: string, markdown = Promise.resolve(text), json = blocks(text)) => act(async () => {
  const props = root.root.findByType(Editor).props;
  if (props.onDraft) props.onDraft({ json, markdown });
  else void markdown.then(value => props.onChange({ json, markdown: value }));
});
let row: { markdown: string | null; json: unknown[] | null } | null;
let receipt: boolean | undefined;
let failSave: boolean;
let beforeReply: () => Promise<void>;
let group: () => Promise<void>;
let acknowledged: typeof row | undefined;
let debounce: () => void;
const timeout = globalThis.setTimeout;
const mute = () => spyOn(console, 'log').mockImplementation(noop);
let log: ReturnType<typeof mute>;
beforeEach(async () => {
  session.clear();
  warnings.length = statuses.length = writes.length = copied.length = 0;
  marked.mockClear();
  dismissed.mockClear();
  row = null;
  receipt = true;
  failSave = false;
  acknowledged = undefined;
  beforeReply = group = noopAsync;
  log = mute();
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    if ([4000, 500, 350].includes(ms)) return queueMicrotask(fn);
    return timeout(fn, ms);
  }) as unknown as typeof setTimeout;
  Object.defineProperty(globalThis, 'window', { configurable: true, value: Object.assign(new EventTarget(), {
    sessionStorage: storage, localStorage: storage, clearTimeout,
    setTimeout(fn: () => void, ms: number) {
      if (ms !== 800) return timeout(fn, ms);
      debounce = fn;
      return 42;
    },
  }) });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: storage });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
    writeText: async (text: string) => { copied.push(text); },
  } });
  mockIPC(async (command, args: any) => {
    switch (command) {
      case 'get_transcription_status': return { is_processing: false, chunks_in_queue: 0 };
      case 'api_save_transcript':
        if (failSave) throw new Error('Commit rejected');
        if (args.initialNotes && receipt) row = { ...args.initialNotes };
        await beforeReply();
        return { meeting_id: 'created', notes_saved: receipt };
      case 'api_set_meeting_group': return group();
      case 'api_get_meeting': return { id: 'created', title: 'Synthetic' };
      case 'api_delete_meeting': return { status: 'success' };
      case 'api_get_meeting_notes': return row && { ...row, updatedAt: '2026-01-01' };
      case 'api_save_meeting_notes':
        writes.push(args.markdown);
        row = { markdown: args.markdown, json: args.json };
        return;
      default: throw new Error(`Unexpected IPC: ${command}`);
    }
  });
  onWorkspaceChange(['meetings'], () => { acknowledged = row; });
  beginLiveSession('Synthetic', Date.now() - 70_000);
  root = create(<></>);
  await show(live());
});
afterEach(async () => {
  await act(async () => root.unmount());
  clearMocks();
  log.mockRestore();
  globalThis.setTimeout = timeout;
  Reflect.deleteProperty(navigator, 'clipboard');
  Reflect.deleteProperty(globalThis, 'sessionStorage');
  Reflect.deleteProperty(globalThis, 'window');
});

test('opening the announced meeting and saving before delayed group assignment cannot be overwritten by Stop', async () => {
  const filing = deferred();
  const release = deferred();
  writePendingGroup({ id: 'group', name: 'Fixture' });
  group = () => { filing.resolve(); return release.promise; };
  await type('During call');
  await show(<></>); // navigating away flushes the recorder
  const stopping = handleStop(true);
  await filing.promise;
  await show(<Saved />);
  const initial = saved.initial;
  await act(async () => saved.schedule({ json: blocks('Edited'), markdown: Promise.resolve('Edited') }));
  await act(async () => debounce());
  expect(saved.state).toBe('saved');
  expect(row?.markdown).toBe('Edited');
  release.resolve();
  await stopping;
  expect(row?.markdown).toBe('Edited');
  expect(initial).toMatchObject({ markdown: 'During call' });
  expect(acknowledged?.markdown).toBe('During call');
  expect(writes).toEqual(['Edited']);
});

test('even before the Stop reply, an independent refresh sees the original and can intentionally clear it', async () => {
  await type('Already visible');
  await show(<></>);
  const committed = deferred();
  const release = deferred();
  beforeReply = () => { committed.resolve(); return release.promise; };
  const stopping = handleStop(true);
  await committed.promise;
  expect(acknowledged).toBeUndefined();
  await show(<Saved />);
  expect(saved.initial).toMatchObject({ markdown: 'Already visible' });
  await act(async () => saved.schedule({ json: blocks(''), markdown: Promise.resolve('') }));
  await act(async () => debounce());
  expect(saved.state).toBe('saved');
  release.resolve();
  await stopping;
  expect(row).toEqual({ markdown: null, json: null });
  expect(writes).toHaveLength(1);
});

test('the last live keystroke is committed before even the IPC reply; late conversion and unmount cannot resurrect it', async () => {
  const delayed = deferred<string>();
  await type('Earlier');
  await type('Last keystroke', delayed.promise);
  await show(live(true));
  const editable = root.root.findByType(Editor).props.editable;
  let committed: typeof row | undefined;
  beforeReply = async () => { committed = row; };
  await handleStop(true);
  await act(async () => delayed.resolve('Last keystroke'));
  await show(<></>);
  expect(committed).toEqual({ markdown: 'Last keystroke', json: blocks('Last keystroke') });
  expect(editable).toBe(false);
  expect(readLiveNotes()).toBeNull();
  expect(writes).toHaveLength(0);
});

test('a nontext-only live note survives without Markdown', async () => {
  const image = [{ type: 'image', props: { url: 'fixture.png' }, children: [] }] as unknown as NotesDraft['json'];
  await type('', Promise.resolve(''), image);
  await show(<></>);
  await handleStop(true);
  expect(row).toEqual({ markdown: null, json: image });
});

test('an explicit clear and a recording with no notes have distinct native inputs', async () => {
  await type('Removed');
  await type('');
  await show(<></>);
  await handleStop(true);
  expect(row).toEqual({ markdown: null, json: null });
  row = null;
  beginLiveSession('Next', Date.now());
  await handleStop(true);
  expect(row).toBeNull();
  expect(warnings).toHaveLength(0);
});

test('failure to persist an explicit clear is reported without restoring text or copying a blank', async () => {
  receipt = false;
  await type('Removed');
  await type('');
  await show(<></>);
  await handleStop(true);
  expect(readLiveNotes()).toMatchObject({ markdown: '', json: null });
  expect(warnings).toHaveLength(1);
  expect(warnings[0]?.action).toBeUndefined();
  expect(writes).toHaveLength(0);
});

for (const value of [false, undefined]) {
  test(`a ${String(value)} notes receipt preserves a copyable draft without an unsafe later upsert`, async () => {
    receipt = value;
    await type('Keep this');
    await show(<></>);
    await handleStop(true);
    expect(marked).toHaveBeenCalledTimes(1);
    expect(readLiveNotes()?.markdown).toBe('Keep this');
    expect(warnings).toHaveLength(1);
    beginLiveSession('Next', Date.now());
    await warnings[0].action.onClick({ preventDefault: noop });
    expect(copied).toEqual(['Keep this']);
    expect(writes).toHaveLength(0);
  });
}

test('deleting a failed handoff retires the copy action and only that recording’s retained draft', async () => {
  receipt = false;
  await type('Retained');
  await show(<></>);
  await handleStop(true);
  await deleteMeetings(['other']);
  expect(readLiveNotes()?.markdown).toBe('Retained');
  expect(dismissed).not.toHaveBeenCalled();
  await deleteMeetings(['created']);
  expect(readLiveNotes()).toBeNull();
  expect(dismissed).toHaveBeenCalledTimes(1);
  await warnings[0].action.onClick({ preventDefault: noop });
  expect(copied).toHaveLength(0);
});

test('storage denial does not lose the failed live draft or let a subsequent delete erase another recording', async () => {
  Object.defineProperty(window, 'localStorage', { get() { throw new Error('Storage unavailable'); } });
  receipt = false;
  await type('First');
  await show(<></>);
  await handleStop(true);
  expect(readLiveNotes()?.markdown).toBe('First');
  beginLiveSession('Next', Date.now());
  await show(live());
  await type('Next note');
  await deleteMeetings(['created']);
  expect(readLiveNotes()?.markdown).toBe('Next note');
});

test('a rejected meeting save leaves the original draft, with no announcement or success marker', async () => {
  const errors = spyOn(console, 'error').mockImplementation(noop);
  try {
    failSave = true;
    await type('Recover this');
    await show(<></>);
    await handleStop(true);
    expect(readLiveNotes()?.markdown).toBe('Recover this');
    expect(marked).not.toHaveBeenCalled();
    expect(statuses).not.toContain('done');
    expect(acknowledged).toBeUndefined();
    expect(writes).toHaveLength(0);
  } finally {
    errors.mockRestore();
  }
});
