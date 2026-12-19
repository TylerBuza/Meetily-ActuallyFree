import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { TranscriptSegmentData } from '@/types';
import type { VirtualizedTranscriptViewProps } from '@/components/VirtualizedTranscriptView';

mock.module('framer-motion', () => ({ motion: { div: 'div' } }));
mock.module('@/hooks/useUserName', () => ({ useUserName: () => 'Local' }));
const { VirtualizedTranscriptView } = await import('@/components/VirtualizedTranscriptView');

let root: ReactTestRenderer;
const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;
const motion = Object.assign(new EventTarget(), { matches: false });
const line = (id: string, text: string, timestamp = 0, speaker = 'Speaker 1'): TranscriptSegmentData => ({
  id, text, speaker, timestamp, endTime: timestamp + 1,
});
function show(segments: TranscriptSegmentData[], props: Partial<VirtualizedTranscriptViewProps> = {}) {
  act(() => root.update(<VirtualizedTranscriptView segments={segments} isRecording enableStreaming textMode="verbatim" {...props} />));
}
const text = (id = 'a') => root.root.findByProps({ id: `segment-${id}` }).findByType('p').children.join('');
const advance = (ms: number) => {
  const pending = [...frames.values()];
  frames.clear();
  act(() => { for (const run of pending) run(performance.now() + ms); });
};
beforeEach(() => {
  motion.matches = false;
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { matchMedia: (query: string) => query === '(prefers-reduced-motion: reduce)' ? motion : null },
  });
  Object.assign(globalThis, {
    requestAnimationFrame: (run: FrameRequestCallback) => { frames.set(++frameId, run); return frameId; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  });
  root = create(<></>);
});
afterEach(() => {
  act(() => root.unmount());
  frames.clear();
  for (const key of ['window', 'document', 'requestAnimationFrame', 'cancelAnimationFrame']) Reflect.deleteProperty(globalThis, key);
});

test('a new fragment merged into a short live turn is immediately visible under the first ID', () => {
  const first = line('a', 'Hello');
  show([first]);
  show([first, line('b', 'from the same speaker', 1.5)]);
  expect(text()).toBe('Hello from the same speaker');
  expect(frames.size).toBe(0);
});

test('an append or correction during a reveal retires the old prefix and its pending frame', () => {
  const first = line('a', 'The draft is ready');
  show([first]);
  expect(text()).toBe('The d');
  const stale = [...frames.values()][0];
  show([first, line('b', 'for review', 1.5)]);
  expect(text()).toBe('The draft is ready for review');
  expect(frames.size).toBe(0);
  show([line('a', 'Corrected text')]);
  expect(text()).toBe('Corrected text');
  show([first, line('c', 'Next speaker', 2, 'You')]);
  act(() => stale(performance.now() + 5000));
  expect(text()).toBe(first.text);
  expect(text('c')).toBe('Next ');
  advance(900);
  expect(text('c')).toBe('Next speaker');
});

test('equal tail text survives array churn and a label change; delayed frames catch up and finish', () => {
  const first = line('a', 'Longer live text '.repeat(20));
  show([first]);
  advance(80);
  const prefix = text();
  expect(prefix.length).toBeGreaterThan(5);
  expect(prefix.length).toBeLessThan(first.text.length);
  show([{ ...first, speaker: 'Alice' }]);
  expect(text()).toBe(prefix);
  expect(frames.size).toBe(1);
  advance(1500);
  expect(text()).toBe(first.text);
  expect(frames.size).toBe(0);
  expect(root.root.findAllByProps({ isStreaming: true })).toHaveLength(0);
  show([{ ...first, text: `${first.text}Done.` }]);
  expect(text()).toBe(`${first.text}Done.`);
});

test('initial and later prefixes never cut an emoji or supplementary Chinese character in half', () => {
  const full = '中文开场📣𠀀🌱𠮷'.repeat(4);
  show([line('a', full)]);
  expect(text()).toBe('中文开场📣');
  for (let elapsed = 16; elapsed < 360; elapsed += 16) {
    advance(elapsed);
    expect(full.startsWith(text())).toBe(true);
    expect(text()).not.toMatch(/[\uD800-\uDBFF]$/);
  }
  advance(1000);
  expect(text()).toBe(full);
  expect(frames.size).toBe(0);
});

test('speaker edits that join and split existing turns never retype already displayed words', () => {
  const a = line('a', 'Already shown');
  const b = line('b', 'Second thought', 2, 'You');
  show([a, b]);
  advance(900);
  show([a, { ...b, speaker: a.speaker }]);
  expect(text()).toBe('Already shown Second thought');
  expect(frames.size).toBe(0);
  show([a, b]);
  expect(text('b')).toBe('Second thought');
  expect(frames.size).toBe(0);
});

test('reduced motion at mount or mid-reveal shows the entire line without replaying it', () => {
  const first = line('a', 'Already visible');
  motion.matches = true;
  show([first]);
  expect(text()).toBe(first.text);
  expect(frames.size).toBe(0);
  motion.matches = false;
  act(() => { motion.dispatchEvent(new Event('change')); });
  expect(text()).toBe(first.text);
  show([line('b', 'New live line')]);
  expect(text('b')).toBe('New l');
  motion.matches = true;
  act(() => { motion.dispatchEvent(new Event('change')); });
  expect(text('b')).toBe('New live line');
  expect(frames.size).toBe(0);
});

test('a reduced-motion search jump keeps the target visible without animating the row or scrolling smoothly', () => {
  motion.matches = true;
  const scrollIntoView = mock((_options: ScrollIntoViewOptions) => {});
  const getElementById = mock((_id: string) => ({ scrollIntoView }));
  Object.assign(globalThis, { document: { getElementById } });
  show([line('a', 'First line'), line('b', 'Second line', 2)], { highlightSegmentId: 'b' });
  advance(20);
  expect(getElementById).toHaveBeenCalledWith('segment-a');
  expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', behavior: 'auto' });
  expect(root.root.findAllByProps({ initial: false })).toHaveLength(1);
  const bubble = root.root.findByType('p').parent!;
  expect(bubble.props.className).toContain('motion-reduce:ring-2');
  expect(text()).toBe('First line Second line');
});

test('pause, Stop, a disabled effect and unmount all release the frame', () => {
  for (const props of [{ isPaused: true }, { isStopping: true }, { isProcessing: true }, { isRecording: false }, { enableStreaming: false }]) {
    const first = line('a', 'Complete sentence');
    show([]);
    show([first]);
    expect(frames.size).toBe(1);
    show([first], props);
    expect(text()).toBe(first.text);
    expect(frames.size).toBe(0);
    show([first]);
    expect(text()).toBe(first.text);
  }
  show([line('b', 'Another sentence')]);
  expect(frames.size).toBe(1);
  act(() => root.update(<></>));
  expect(frames.size).toBe(0);
});
