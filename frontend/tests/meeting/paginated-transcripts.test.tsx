import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import type { PaginatedTranscriptsResponse, Transcript } from '@/types';
import type { VirtualizedTranscriptViewProps } from '@/components/VirtualizedTranscriptView';

type Request = { meetingId: string; offset: number; limit: number };
const requests: Request[] = [];
const offsets = (id = 'A') => requests.filter(r => r.meetingId === id).map(r => r.offset);
const line = (i: number): Transcript => ({
  id: `t${i}`, timestamp: 'wall', audio_start_time: i * 3, audio_end_time: i * 3 + 1,
  text: `Line ${i}`, speaker: i % 2 ? 'You' : 'Speaker 1',
});
function page(offset: number, count = 500): PaginatedTranscriptsResponse {
  const length = Math.min(100, count - offset);
  return { transcripts: Array.from({ length }, (_, i) => line(i + offset)), total_count: count, has_more: offset + length < count };
}
function pendingPage() {
  let finish!: (data: PaginatedTranscriptsResponse) => void;
  const promise = new Promise<PaginatedTranscriptsResponse>(resolve => { finish = resolve; });
  return { finish, promise };
}
let load: (request: Request) => Promise<PaginatedTranscriptsResponse>;
let clock = 0;
mock.module('@tauri-apps/api/core', () => ({ invoke: async (name: string, args: Request) => {
  if (name === 'api_get_meeting_metadata') {
    return { id: args.meetingId, title: args.meetingId, created_at: '', updated_at: '', speaker_label_counts: [] };
  }
  if (name !== 'api_get_meeting_transcripts') throw Error(`Unexpected IPC: ${name}`);
  requests.push(args);
  const data = await load(args);
  clock += 3;
  return data;
} }));

// Exercise the meeting page's actual search effect and hook together, while
// isolating the unrelated editor, audio device, summary and dialog lifecycles.
const empty = () => null;
const seek = mock((_seconds: number, _play?: boolean) => {});
let view: VirtualizedTranscriptViewProps;
const highlights = new Set<string>();
mock.module('@/components/VirtualizedTranscriptView', () => ({
  VirtualizedTranscriptView: (props: VirtualizedTranscriptViewProps) => {
    view = props;
    if (props.highlightSegmentId) highlights.add(props.highlightSegmentId);
    return null;
  },
}));
mock.module('framer-motion', () => ({ motion: { div: 'div' } }));
mock.module('@/lib/analytics', () => ({ default: { trackPageView: empty } }));
mock.module('@/lib/meeting-actions', () => ({ renameMeeting: empty }));
mock.module('@/lib/workspace-api', () => ({ announceChange: empty, getMeetingGroup: async () => null, setMeetingGroup: empty }));
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => ({}) }));
mock.module('@/contexts/ConfigContext', () => ({ useConfig: () => ({}) }));
mock.module('@/contexts/PostCallJobsContext', () => ({
  useMeetingJobs: () => ({ idle: true, admitting: false, resolved: true, commitRevision: 0 }),
  postCallMarker: () => 'fixture',
  savePostCallMarker: empty,
}));
mock.module('@/contexts/WorkspaceContext', () => ({ useWorkspace: () => ({ people: [] }) }));
mock.module('@/hooks/useMeetingAudio', () => ({
  PLAYBACK_RATES: [], SLOW_PLAYBACK_RATES: [], useMeetingAudio: () => ({ status: 'ready', seek }),
}));
mock.module('@/hooks/useWaveform', () => ({ useWaveform: empty }));
mock.module('@/hooks/useLabs', () => ({ useLabs: () => ({ labs: {}, ready: false }) }));
for (const hook of ['useSummaryGeneration', 'useTemplates', 'useCopyOperations', 'useMeetingOperations']) {
  mock.module(`@/hooks/meeting-details/${hook}`, () => ({ [hook]: () => ({}) }));
}
for (const path of [
  'MeetingDetails/TemplateEditorModal', 'MeetingDetails/MeetingExportDialog', 'MeetingDetails/PostCallProcessingDialog',
  'meeting/MeetingHeader', 'meeting/MeetingDocument', 'meeting/AudioPlayerBar', 'people/PersonCard', 'people/SpeakerIdentityDialog',
]) mock.module(`@/components/${path}`, () => ({ [path.split('/')[1]]: empty }));

const { usePaginatedTranscripts } = await import('@/hooks/usePaginatedTranscripts');
const { default: PageContent } = await import('@/app/meeting-details/page-content');
let result: ReturnType<typeof usePaginatedTranscripts>;
function Meeting({ id, focus, time }: { id: string | null; focus?: string; time?: number }) {
  result = usePaginatedTranscripts({ meetingId: id });
  if (!result.metadata || result.metadata.id !== id) return null;
  return <PageContent meeting={{ ...result.metadata, transcripts: result.transcripts }} summaryData={null}
    segments={result.segments} hasMore={result.hasMore} isLoadingMore={result.isLoadingMore}
    onLoadMore={result.loadMore} focusTranscriptId={focus} focusTime={time} />;
}
let root: ReactTestRenderer;
const show = (id: string | null, focus?: string, time?: number) =>
  act(async () => root.update(<Meeting id={id} focus={focus} time={time} />));
beforeEach(() => {
  requests.length = 0;
  clock = 1000;
  spyOn(Date, 'now').mockImplementation(() => clock);
  load = async ({ offset }) => page(offset);
  seek.mockClear();
  highlights.clear();
  root = create(<></>);
});
afterEach(() => {
  act(() => root.unmount());
  mock.restore();
});

test('a search jump reaches t350 with 3 ms per page, then stops and can retarget', async () => {
  await show('A', 't350', 1050);
  if (process.env.MEETILY_MEASURE_UI) console.log('t350 offsets, loaded, simulated IPC ms:', offsets(), result.loadedCount, clock - 1000);
  expect(offsets()).toEqual([0, 100, 200, 300]);
  expect(result.loadedCount).toBe(400);
  expect(view.segments[350]).toMatchObject({ id: 't350', timestamp: 1050, speaker: 'Speaker 1' });
  expect(view.highlightSegmentId).toBe('t350');
  const previous = view;
  await show('A', 't450', 1350);
  expect(offsets()).toEqual([0, 100, 200, 300, 400]);
  expect(seek.mock.calls).toEqual([[1050], [1350]]);
  expect(view.onSeek).toBe(previous.onSeek);
  expect(view.onSpeakerClick).toBe(previous.onSpeakerClick);
  view.onSeek!(1350, 't450');
  expect(seek).toHaveBeenLastCalledWith(1350, true);
});

test('a time link never flashes intermediate page tails', async () => {
  await show('A', undefined, 1050);
  expect([...highlights]).toEqual(['t350']);
  expect(offsets()).toEqual([0, 100, 200, 300]);
});

for (const target of ['t250', undefined]) {
  test(`a ${target ? 'line' : 'time'} request survives page replacement and changes with navigation`, async () => {
    await show('A', target, 750);
    const request = view.highlightRequestKey;
    expect(request).toBeTruthy();
    expect(view.highlightSegmentId).toBe('t250');
    const last = pendingPage();
    load = async ({ offset }) => offset === 200 ? last.promise : page(offset);
    await act(async () => result.refetch());
    expect(offsets()).toEqual([0, 100, 200, 0, 100, 200]);
    expect(result.loadedCount).toBe(200);
    expect(view.highlightSegmentId).toBeNull();
    expect(view.highlightRequestKey).toBe(request);
    await act(async () => last.finish(page(200)));
    expect(view.highlightSegmentId).toBe('t250');
    expect(view.highlightRequestKey).toBe(request);
    expect(seek.mock.calls).toEqual([[750]]);
    await show('A', target, 750.1);
    expect(view.highlightSegmentId).toBe('t250');
    expect(view.highlightRequestKey).not.toBe(request);
    await show('A');
    expect(view.highlightRequestKey).toBeNull();
  });
}

test('overlap at a page boundary does not hide a later line spoken at the linked time', async () => {
  load = async ({ offset }) => {
    const data = page(offset);
    if (offset === 0) data.transcripts[99].audio_end_time = 305;
    return data;
  };
  await show('A', undefined, 300);
  expect(offsets()).toEqual([0, 100]);
  expect([...highlights]).toEqual(['t100']);
});

test('equal starts spanning pages keep native order, including missing timestamps', async () => {
  const rows = [
    { ...line(2), audio_start_time: undefined, audio_end_time: undefined },
    { ...line(1), audio_start_time: 3 },
    { ...line(0), audio_start_time: 3, audio_end_time: 5 },
    line(3),
  ];
  load = async ({ offset }) => ({
    transcripts: rows.slice(offset, offset + 2), total_count: rows.length, has_more: offset === 0,
  });
  await show('A', undefined, 3);
  expect(offsets()).toEqual([0, 2]);
  expect([...highlights]).toEqual(['t0']);
  expect(result.segments.map(segment => segment.id)).toEqual(['t2', 't1', 't0', 't3']);
  expect(result.segments[0].missingAudioTime).toBe(true);
});

test('a missing target is bounded by the native count, including meetings over 41 pages', async () => {
  load = async ({ offset }) => page(offset, 4250);
  await show('A', 'missing');
  expect(offsets()).toEqual(Array.from({ length: 43 }, (_, i) => i * 100));
  expect(result.loadedCount).toBe(4250);
  expect(result.hasMore).toBe(false);
});

test('concurrent triggers share an offset; a stale completion cannot unlock the next meeting', async () => {
  const a = pendingPage();
  const b = pendingPage();
  load = async ({ meetingId, offset }) => offset === 100 ? (meetingId === 'A' ? a : b).promise : page(offset);
  await show('A');
  const old = result;
  act(() => { void old.loadMore(); void old.loadMore(); });
  expect(offsets()).toEqual([0, 100]);
  await show('B');
  act(() => { void result.loadMore(); void result.loadMore(); });
  expect(offsets('B')).toEqual([0, 100]);
  await act(async () => a.finish(page(100)));
  expect(result.loadedCount).toBe(100);
  expect(result.isLoadingMore).toBe(true);
  act(() => { void result.loadMore(); void old.loadMore(); void old.refetch(); });
  await act(async () => b.finish(page(100)));
  expect(result.metadata?.id).toBe('B');
  expect(result.loadedCount).toBe(200);
  expect(result.isLoadingMore).toBe(false);
  expect(offsets('B')).toEqual([0, 100]);
  expect(offsets()).toEqual([0, 100]);
});

test('refresh supersedes a pending append; a cleared route can reopen the same ID', async () => {
  const previous = pendingPage();
  const next = pendingPage();
  await show('A');
  load = () => previous.promise;
  act(() => { void result.loadMore(); });
  load = async ({ offset }) => offset ? next.promise : page(0);
  await act(async () => result.refetch());
  expect(result.isLoadingMore).toBe(false);
  act(() => { void result.loadMore(); });
  await act(async () => previous.finish(page(100, 135)));
  expect(result.isLoadingMore).toBe(true);
  expect(result.loadedCount).toBe(100);
  await act(async () => next.finish(page(100)));
  expect(result.loadedCount).toBe(200);
  await show(null);
  expect(result.loadedCount).toBe(0);
  await show('A');
  expect(result.loadedCount).toBe(100);
  expect(offsets()).toEqual([0, 100, 0, 100, 0]);
});

test('a failed refresh rejects without replacing the roster or rows; retry publishes both', async () => {
  await show('A');
  const previous = result;
  spyOn(console, 'error').mockImplementation(() => {});
  load = async () => { throw Error('Synthetic lock'); };
  await act(async () => { await expect(result.refetch()).rejects.toThrow('Synthetic lock'); });
  expect(result.metadata).toBe(previous.metadata);
  expect(result.transcripts).toBe(previous.transcripts);
  expect(result.isLoading).toBe(false);
  expect(result.error).toBeNull();
  load = async () => ({ ...page(0, 1), transcripts: [{ ...line(0), speaker: 'Renamed' }] });
  await act(async () => result.refetch());
  expect(result.metadata).not.toBe(previous.metadata);
  expect(result.segments[0]).toMatchObject({ id: 't0', timestamp: 0, text: 'Line 0', speaker: 'Renamed' });
  expect(result.hasMore).toBe(false);
});

test('a late initial page after a route change or reset cannot replace current data', async () => {
  const pending = pendingPage();
  load = () => pending.promise;
  await show('A');
  load = async () => page(0, 2);
  await show('B');
  await act(async () => pending.finish(page(0)));
  expect(result.metadata?.id).toBe('B');
  expect(result.loadedCount).toBe(2);
  const refresh = pendingPage();
  load = () => refresh.promise;
  await act(async () => { void result.refetch(); });
  act(() => result.reset());
  await act(async () => refresh.finish(page(0)));
  expect(result.metadata).toBeNull();
  expect(result.loadedCount).toBe(0);
});

test('duplicate IDs never render twice, but offsets advance by the raw page size', async () => {
  load = async ({ offset }) => ({
    transcripts: offset === 0 ? [line(0), line(0)] : offset === 2 ? [line(0), line(1), line(1)] : [line(2)],
    total_count: 6, has_more: offset < 5,
  });
  await show('A', 't2');
  expect(offsets()).toEqual([0, 2, 5]);
  expect(result.transcripts).toEqual([line(0), line(1), line(2)]);
});

for (const failure of ['empty', 'repeat', 'error']) {
  test(`no retry loop when the next page returns ${failure}`, async () => {
    load = async ({ offset }) => {
      if (!offset) return page(0);
      if (failure === 'error') throw Error('Synthetic database error');
      return { transcripts: failure === 'empty' ? [] : page(0).transcripts, total_count: 9999, has_more: true };
    };
    spyOn(console, 'error').mockImplementation(() => {});
    await show('A', 'missing');
    expect(result.error).toBe(failure === 'error' ? 'Failed to load transcripts' : null);
    expect(result.hasMore).toBe(false);
    expect(result.isLoadingMore).toBe(false);
    expect(offsets()).toEqual([0, 100]);
    expect(result.loadedCount).toBe(100);
  });
}
