import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, mock, test } from 'bun:test';
import type { MeetingMetadata, PaginatedTranscriptsResponse, Transcript } from '../../src/types';

type Request = { meetingId: string; speakerLabels: string[]; limit: number; offset: number };
const requests: Request[] = [];
const rows: Transcript[] = Array.from({ length: 202 }, (_, i) => ({
  id: String(i), text: `Line ${i}`, timestamp: 'wall',
  speaker: i < 100 ? 'Speaker 20' : i === 200 ? 'C++ + Speaker 2' : 'Speaker 2',
  audio_start_time: i === 201 ? undefined : (i - 100) * 1.25,
}));
const meeting: MeetingMetadata = {
  id: 'm', title: 'Sample', created_at: '', updated_at: '',
  speaker_label_counts: [
    { label: 'Speaker 20', count: 100 }, { label: 'Speaker 2', count: 101 },
    { label: 'C++ + Speaker 2', count: 1 },
  ],
};
async function fetchPage({ speakerLabels, offset, limit }: Request): Promise<PaginatedTranscriptsResponse> {
  const matches = rows.filter(row => speakerLabels.includes(row.speaker!));
  return { transcripts: matches.slice(offset, offset + limit), total_count: matches.length, has_more: matches.length > offset + limit };
}
let load = fetchPage;
mock.module('@tauri-apps/api/core', () => ({ invoke: (command: string, request: Request) => {
  expect(command).toBe('api_get_meeting_transcripts');
  requests.push(request);
  return load(request);
} }));
mock.module('@/hooks/useUserName', () => ({ useUserName: () => 'Local' }));
mock.module('@/components/VirtualizedTranscriptView', () => ({
  VirtualizedTranscriptView: (props: any) => <div data-view {...props} />,
}));
const { SpeakerLineReview, reviewSpeakerAfterEdit } = await import('../../src/components/meeting/SpeakerLineReview');
let root: ReactTestRenderer;
const play = mock((_seconds: number) => {});
const clear = mock(() => {});
const props = { meeting, speaker: 'Speaker 2', onClear: clear, onIdentify: () => {}, onPlay: play, onShowRemaining: () => {} };
const button = (label: string) => root.root.findByProps({ 'aria-label': label }).findByType('button');
const view = () => root.root.findByProps({ 'data-view': true }).props;
const toolbar = () => root.root.findByProps({ role: 'group' });
const playButton = () => root.root.findAllByType('button').find(node => node.children.includes(' Play'))!;
afterEach(async () => {
  await act(async () => root?.unmount());
  load = fetchPage;
  play.mockClear();
  clear.mockClear();
  requests.length = 0;
});

test('review requests exact raw labels, crosses pages in both directions and seeks original seconds', async () => {
  await act(async () => { root = create(<SpeakerLineReview {...props} />); });
  expect(requests[0]).toEqual({ meetingId: 'm', speakerLabels: ['Speaker 2', 'C++ + Speaker 2'], limit: 100, offset: 0 });
  expect(view().segments[0].id).toBe('100');
  await act(async () => playButton().props.onClick());
  expect(play).toHaveBeenCalledWith(0);
  await act(async () => view().onSeek(123.75, '199'));
  expect(view().reviewIndex).toBe(99);
  await act(async () => toolbar().props.onKeyDown({ key: 'ArrowDown', preventDefault() {} }));
  expect(requests[1].offset).toBe(100);
  expect(view().segments[0].speaker).toBe('C++ + Speaker 2');
  await act(async () => playButton().props.onClick());
  expect(play).toHaveBeenLastCalledWith(125);
  await act(async () => button('Next line').props.onClick());
  expect(playButton().props.disabled).toBe(true);
  await act(async () => button('Previous line').props.onClick());
  await act(async () => button('Previous line').props.onClick());
  expect(view().reviewIndex).toBe(99);
  expect(requests[2].offset).toBe(0);
  await act(async () => root.update(<SpeakerLineReview {...props} onPlay={undefined} />));
  expect(playButton().props.disabled).toBe(true);
  expect(view().onSeek).toBeUndefined();
});

test('a late response cannot replace the newly selected component or meeting', async () => {
  let finish!: (data: PaginatedTranscriptsResponse) => void;
  load = () => new Promise(resolve => { finish = resolve; });
  await act(async () => { root = create(<SpeakerLineReview {...props} />); });
  load = fetchPage;
  await act(async () => root.update(<SpeakerLineReview {...props} speaker="C++" meeting={{ ...meeting, id: 'new' }} />));
  expect(requests[1].speakerLabels).toEqual(['C++ + Speaker 2']);
  await act(async () => finish(await fetchPage(requests[0])));
  expect(view().segments.map((row: Transcript) => row.id)).toEqual(['200']);
});

test('bulk changes follow the saved name; line changes stay scoped and refresh even with identical counts', async () => {
  const edit = { from: 'Speaker 2', to: 'Rowan' };
  expect(reviewSpeakerAfterEdit(props, { ...edit, scope: 'all' }).speaker).toBe('Rowan');
  expect(reviewSpeakerAfterEdit({ speaker: 'C++' }, edit).speaker).toBe('C++');
  expect(reviewSpeakerAfterEdit(props, { ...edit, scope: 'line' }).speaker).toBe('Speaker 2');
  await act(async () => { root = create(<SpeakerLineReview {...props} />); });
  await act(async () => button('Next line').props.onClick());
  load = async () => ({
    transcripts: [rows[101], { ...rows[200], speaker: 'Rowan + Speaker 2' }], total_count: 2, has_more: false,
  });
  await act(async () => root.update(<SpeakerLineReview {...props} meeting={{ ...meeting, speaker_label_counts: [...meeting.speaker_label_counts] }} />));
  expect(view().segments[1].speaker).toBe('Rowan + Speaker 2');
  expect(view().reviewIndex).toBe(0);
  expect(view().segments[view().reviewIndex].id).toBe('101');
});

test('grouped navigation keeps the unchanged case variant available after an exact rename', async () => {
  const grouped = { ...meeting, speaker_label_counts: [
    { label: 'Alice', count: 1 }, { label: 'Bob + alice', count: 1 }, { label: 'Bob', count: 2 },
  ] };
  const onShowRemaining = mock((_label: string) => {});
  load = async ({ speakerLabels }) => ({
    transcripts: speakerLabels.map((speaker, index) => ({ ...rows[index], speaker })),
    total_count: speakerLabels.length, has_more: false,
  });
  await act(async () => { root = create(<SpeakerLineReview {...props} meeting={grouped} speaker="Alice" />); });
  expect(requests[0].speakerLabels).toEqual(['Alice', 'Bob + alice']);
  expect(toolbar().props['aria-label']).toBe('Review lines by Alice / alice');
  const change = reviewSpeakerAfterEdit({ speaker: 'Alice' }, { from: 'alice', to: 'Rowan', scope: 'all' });
  const updated = { ...meeting, speaker_label_counts: [{ label: 'Alice', count: 1 }, { label: 'Bob + Rowan', count: 1 }] };
  await act(async () => root.update(<SpeakerLineReview {...props} {...change} meeting={updated} onShowRemaining={onShowRemaining} />));
  expect(requests[1].speakerLabels).toEqual(['Bob + Rowan']);
  const remaining = root.root.findAllByType('button').find(node => node.findAllByType('span').some(span => span.children.includes('Alice')))!;
  await act(async () => remaining.props.onClick());
  expect(onShowRemaining).toHaveBeenCalledWith('Alice');
});

test('a failed page is retryable without exposing unfiltered lines', async () => {
  load = async () => { throw Error('unavailable'); };
  await act(async () => { root = create(<SpeakerLineReview {...props} />); });
  expect(root.root.findAllByProps({ 'data-view': true })).toHaveLength(0);
  load = fetchPage;
  await act(async () => root.root.findAllByType('button').find(b => b.children.includes('Retry'))!.props.onClick());
  expect(requests[1]).toEqual(requests[0]);
  expect(view().segments[0].id).toBe('100');
});

test('when a line edit removes the original spelling, Identify uses the remaining stored label', async () => {
  const onIdentify = mock((_label: string) => {});
  const remaining = { ...meeting, speaker_label_counts: [{ label: 'Bob + alice', count: 1 }] };
  load = async () => ({ transcripts: [{ ...rows[100], speaker: 'Bob + alice' }], total_count: 1, has_more: false });
  await act(async () => {
    root = create(<SpeakerLineReview {...props} meeting={remaining} speaker="Alice" onIdentify={onIdentify} />);
  });
  await act(async () => root.root.findAllByType('button').find(b => b.children.includes('Identify'))!.props.onClick());
  expect(onIdentify).toHaveBeenCalledWith('alice');
});
