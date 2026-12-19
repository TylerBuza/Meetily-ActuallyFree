import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, mock, test } from 'bun:test';
import type { TranscriptSegmentData } from '@/types';

const clean = mock((text: string) => text);
mock.module('@/lib/labs', () => ({ cleanTranscriptText: clean }));
mock.module('@/hooks/useUserName', () => ({ useUserName: () => 'Alex' }));
const { VirtualizedTranscriptView } = await import('@/components/VirtualizedTranscriptView');

const line = (id: string, speaker: string, timestamp: number, text: string): TranscriptSegmentData =>
  ({ id, speaker, timestamp, text, endTime: timestamp + 1 });
let view: ReactTestRenderer;
const paragraphs = () => view.root.findAllByType('p').map(p => p.children.join(''));
afterEach(() => {
  act(() => view.unmount());
  clean.mockClear();
});

test('appending a fragment only formats the changed turn, preserving its original speaker and seek target', () => {
  const seek = mock(() => {});
  const identify = mock(() => {});
  const render = (segments: TranscriptSegmentData[]) => (
    <VirtualizedTranscriptView segments={segments} textMode="clean" onSeek={seek} onRenameSpeaker={identify} />
  );
  const first = line('a', 'You', 0, 'When?');
  const second = line('b', 'Speaker 2', 3, '  Next   week. ');
  const third = line('c', 'Speaker 2', 6.5, '\nI’ll send times.');
  act(() => { view = create(render([first, second])); });
  expect(clean).toHaveBeenCalledTimes(2);
  act(() => view.update(render([first, second, third])));
  expect(clean).toHaveBeenCalledTimes(3);
  expect(paragraphs()).toEqual(['When?', 'Next week. I’ll send times.']);
  expect(second.text).toBe('  Next   week. ');
  expect(second.endTime).toBe(4);
  const merged = view.root.findByProps({ id: 'segment-b' });
  merged.findByProps({ 'aria-label': 'Play from 00:03' }).props.onClick();
  merged.findAllByType('button')[0].props.onClick({});
  expect(seek).toHaveBeenCalledWith(3, 'b');
  expect(identify).toHaveBeenCalledWith('Speaker 2', 'b');

  act(() => view.update(render([first, second, { ...third, speaker: 'Taylor' }])));
  expect(paragraphs()).toEqual(['When?', second.text, third.text]);
  expect(view.root.findByProps({ id: 'segment-c' }).findAllByType('button')[0].children).toEqual(['Taylor']);
});

test('long runs stay together, while overlap, gaps and speaker changes start new turns', () => {
  const run = Array.from({ length: 1000 }, (_, i) => line(`line${i}`, 'You', i, ` part ${i} `));
  const rest = [
    line('overlap', 'You', 999.5, 'Overlapping'),
    line('gap', 'You', 1003.1, 'After a gap'),
    line('remote', 'Speaker 1', 1005, 'Remote voice'),
  ];
  act(() => { view = create(<VirtualizedTranscriptView textMode="verbatim" segments={[...run, ...rest]} />); });
  expect(paragraphs()).toEqual([run.map(row => row.text.trim()).join(' '), ...rest.map(row => row.text)]);
});

test('live text shows completed Unicode fragments, corrections and relabels immediately', () => {
  const first = line('a', 'You', 0, '中文开场📣𠀀🌱𠮷');
  const second = line('b', 'You', 2, 'Next fragment');
  const render = (segments: TranscriptSegmentData[]) => (
    <VirtualizedTranscriptView segments={segments} isRecording textMode="verbatim" />
  );
  act(() => { view = create(render([first])); });
  expect(paragraphs()).toEqual([first.text]);
  act(() => view.update(render([first, second])));
  expect(paragraphs()).toEqual([`${first.text} ${second.text}`]);
  const corrected = { ...second, text: 'Corrected 📣', speaker: 'Taylor' };
  act(() => view.update(render([first, corrected])));
  expect(paragraphs()).toEqual([first.text, corrected.text]);
  expect(view.root.findByProps({ id: 'segment-b' })).toBeDefined();
});
