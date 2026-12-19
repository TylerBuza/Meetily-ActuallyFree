import React, { createContext, memo, useContext } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

const records = ['a', 'b', 'c', 'd'].map(id => ({ id, title: `Meeting ${id}` }));
const order = records.map(meeting => meeting.id);
const router = { push: mock((_href: string) => {}) };
const rename = mock(async (_id: string, _title: string) => true);
const load = mock(async () => records);
const seconds = createContext(0);
const noop = () => {};

mock.module('next/navigation', () => ({ useRouter: () => router, usePathname: () => '/meetings' }));
mock.module('@/lib/analytics', () => ({ default: { trackBackendConnection: noop } }));
mock.module('@/lib/recording-launch', () => ({ cancelRecordingLaunch: noop }));
mock.module('@/lib/meeting-actions', () => ({ renameMeeting: rename }));
mock.module('@/lib/workspace-api', () => ({ onWorkspaceChange: () => noop }));
mock.module('@tauri-apps/api/core', () => ({ invoke: load }));
mock.module('@tauri-apps/api/event', () => ({ listen: async () => noop }));
mock.module('@/contexts/RecordingStateContext', () => ({
  useRecordingState: () => ({ isRecording: true, cancelPreflight: noop, activeDuration: useContext(seconds) }),
}));

const { SidebarProvider, useSidebar, useSidebarSize } = await import('@/components/Sidebar/SidebarProvider');
const { useMeetingList } = await import('@/hooks/useMeetingList');
let sidebar: ReturnType<typeof useSidebar>;
let list: ReturnType<typeof useMeetingList>;
let sizing: ReturnType<typeof useSidebarSize>;
let renders: number;
let view: ReactTestRenderer;

function Rail() {
  sizing = useSidebarSize();
  return null;
}

const List = memo(function List({ ids }: { ids: string[] }) {
  renders++;
  sidebar = useSidebar();
  list = useMeetingList(ids);
  return null;
});

const app = (time = 0, ids = order) => (
  <seconds.Provider value={time}>
    <SidebarProvider><Rail /><List ids={ids} /></SidebarProvider>
  </seconds.Provider>
);

beforeEach(async () => {
  renders = 0;
  router.push.mockClear();
  rename.mockClear();
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), { innerWidth: 1280 }),
    document: { documentElement: { style: { setProperty: noop, removeProperty: noop } } },
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  });
  await act(async () => { view = create(app()); });
});
afterEach(() => act(() => view.unmount()));

test('clock ticks and rail resizing leave meeting consumers alone', () => {
  const initial = renders;
  for (let i = 1; i <= 6; i++) act(() => view.update(app(i)));
  act(() => sizing.previewSidebar(303));
  expect(sizing.sidebarWidth).toBe(303);
  act(() => sizing.setSidebarWidth(312));
  act(() => sizing.toggleRail());
  expect(sizing.isCollapsed).toBe(true);
  act(() => sizing.toggleRail());
  expect(sizing.sidebarWidth).toBe(312);
  expect(renders).toBe(initial);
  act(() => sidebar.setMeetings(records.slice(1)));
  expect(sidebar.meetings).toHaveLength(3);
  expect(renders).toBeGreaterThan(initial);
});

test('stable row actions follow current sort, filter, deletion and dialog Escape handling', () => {
  const { actions } = list;
  const click = { shiftKey: false, metaKey: false, ctrlKey: false };
  act(() => actions.activate(records[0], { ...click, ctrlKey: true }));
  act(() => view.update(app(1, ['c', 'b', 'd', 'a'])));
  act(() => actions.activate(records[1], { ...click, shiftKey: true }));
  expect(list.selected).toEqual(new Set(['a', 'd', 'b']));
  act(() => view.update(app(1, ['a', 'c'])));
  act(() => actions.activate(records[2], click));
  expect(list.selected.size).toBe(4);
  expect(router.push).not.toHaveBeenCalled();
  act(() => sidebar.setMeetings(records.slice(1)));
  expect(list.selected).toEqual(new Set(['b', 'c', 'd']));
  const escape = () => Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
  const handled = escape();
  handled.preventDefault();
  act(() => { window.dispatchEvent(handled); });
  expect(list.selecting).toBe(true);
  act(() => { window.dispatchEvent(escape()); });
  expect(list.selecting).toBe(false);
  expect(list.actions).toBe(actions);
  act(() => actions.activate(records[2], click));
  expect(router.push).toHaveBeenCalledWith('/meeting-details?id=c');
});

test('a delayed rename cannot replace the newly opened meeting', async () => {
  let resolve!: (ok: boolean) => void;
  rename.mockImplementationOnce(() => new Promise<boolean>(done => { resolve = done; }));
  act(() => list.actions.open(records[0]));
  act(() => list.actions.startRename('a'));
  act(() => { void list.actions.finishRename(records[0], ' New title '); });
  expect(list.renaming).toBeNull();
  expect(rename).toHaveBeenCalledWith('a', 'New title');
  act(() => list.actions.open(records[1]));
  await act(async () => resolve(true));
  expect(sidebar.currentMeeting).toEqual(records[1]);
});

test('a late library response cannot restore an older title or reset unchanged rows', async () => {
  const original = sidebar.meetings;
  const firstPaint = renders;
  await act(async () => { await sidebar.refetchMeetings(); });
  expect(sidebar.meetings).toBe(original);
  expect(renders).toBe(firstPaint);

  let release!: (data: typeof records) => void;
  load.mockImplementationOnce(() => new Promise(done => { release = done; }));
  let oldRequest!: Promise<void>;
  act(() => { oldRequest = sidebar.refetchMeetings(); });
  const next = records.map(item => item.id === 'b' ? { ...item, title: 'Revised title' } : item);
  load.mockImplementationOnce(async () => next);
  await act(async () => { await sidebar.refetchMeetings(); });
  await act(async () => {
    release(records);
    await oldRequest;
  });
  expect(sidebar.meetings[0]).toBe(original[0]);
  expect(sidebar.meetings[1].title).toBe('Revised title');
  expect(sidebar.meetingsStatus).toBe('ready');
});

test('a failed load is distinct from a successful empty library and can be retried', async () => {
  load.mockImplementationOnce(async () => { throw new Error('Test database unavailable'); });
  const log = console.error;
  try {
    console.error = noop;
    await act(async () => { await sidebar.refetchMeetings(); });
  } finally {
    console.error = log;
  }
  expect(sidebar.meetingsStatus).toBe('error');
  let finish!: (data: typeof records) => void;
  load.mockImplementationOnce(() => new Promise(done => { finish = done; }));
  let retry!: Promise<void>;
  act(() => { retry = sidebar.refetchMeetings(); });
  expect(sidebar.meetingsStatus).toBe('loading');
  await act(async () => {
    finish([]);
    await retry;
  });
  expect(sidebar.meetingsStatus).toBe('ready');
  expect(sidebar.meetings).toEqual([]);
});
