import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { TranscriptSegmentData } from '@/types';
import type { VirtualizedTranscriptViewProps } from '@/components/VirtualizedTranscriptView';

// Use the real React adapter and virtualizer. Preserve the caller's key
// function identity while counting how often TanStack needs a key.
const { useVirtualizer: useRealVirtualizer } = await import('@tanstack/react-virtual');
type Options = Parameters<typeof useRealVirtualizer<HTMLDivElement, HTMLDivElement>>[0];
let virtualizer: ReturnType<typeof useRealVirtualizer<HTMLDivElement, HTMLDivElement>>;
let renders = 0;
let keyCalls = 0;
mock.module('@tanstack/react-virtual', () => ({
  useVirtualizer(options: Options) {
    renders++;
    const key = options.getItemKey!;
    const getItemKey = React.useCallback((index: number) => { keyCalls++; return key(index); }, [key]);
    virtualizer = useRealVirtualizer({ ...options, getItemKey });
    return virtualizer;
  },
}));
mock.module('framer-motion', () => ({ motion: { div: 'div' } }));
mock.module('@/hooks/useUserName', () => ({ useUserName: () => 'Local' }));
const { VirtualizedTranscriptView } = await import('@/components/VirtualizedTranscriptView');

const frames = new Map<number, FrameRequestCallback>();
let frameId = 0;
function frame() {
  const pending = [...frames.values()];
  frames.clear();
  act(() => { for (const run of pending) run(performance.now()); });
}
const viewport = Object.assign(new EventTarget(), {
  offsetWidth: 800, offsetHeight: 640, clientHeight: 640, scrollTop: 0, scrollHeight: 0,
  scrollTo: mock(({ top }: { top: number }) => { viewport.scrollTop = top; }),
  ownerDocument: { defaultView: {
    // Keep the idle debounce outside the measured scroll burst.
    setTimeout: () => 1, clearTimeout() {},
    requestAnimationFrame: (run: FrameRequestCallback) => requestAnimationFrame(run),
    cancelAnimationFrame: (id: number) => cancelAnimationFrame(id),
  } },
});
const heights = new Map<number, number>();
function createNodeMock(node: React.ReactElement) {
  const index = node.props['data-index'];
  if (index !== undefined) {
    return { isConnected: true, offsetHeight: heights.get(index) ?? 64, getAttribute: () => String(index) };
  }
  return node.props.className?.includes('overflow-y-auto') ? viewport : {};
}
const lines = (count: number): TranscriptSegmentData[] => Array.from({ length: count }, (_, i) => ({
  id: `t${i}`, text: `Line ${i}`, speaker: i % 2 ? 'You' : 'Speaker 1', timestamp: i * 2, endTime: i * 2 + 1,
}));
let root: ReactTestRenderer;
function show(props: VirtualizedTranscriptViewProps, height = props.segments.length * 64) {
  viewport.scrollHeight = height;
  act(() => root.update(<VirtualizedTranscriptView disableAutoScroll {...props} />));
}
function scroll(top: number) {
  viewport.scrollTop = top;
  viewport.dispatchEvent(new Event('scroll'));
}
let intersect: () => void;
let resize: (() => void) | undefined;
beforeEach(() => {
  resize = undefined;
  Object.assign(globalThis, {
    requestAnimationFrame: (run: FrameRequestCallback) => { frames.set(++frameId, run); return frameId; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    IntersectionObserver: class {
      constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
        intersect = () => notify([{ isIntersecting: true }]);
      }
      observe() {}
      disconnect() {}
    },
    ResizeObserver: class {
      constructor(readonly notify: () => void) {}
      observe() { resize = this.notify; }
      disconnect() { resize = undefined; }
    },
  });
  viewport.scrollTop = 0;
  viewport.scrollTo.mockClear();
  root = create(<></>, { createNodeMock });
});
afterEach(() => {
  act(() => root.unmount());
  frames.clear();
  heights.clear();
  for (const key of ['requestAnimationFrame', 'cancelAnimationFrame', 'IntersectionObserver', 'ResizeObserver']) Reflect.deleteProperty(globalThis, key);
});

test('120 scroll events across 3,000 turns render once per range and measure only incoming rows', () => {
  const segments = lines(3000);
  show({ segments });
  renders = keyCalls = 0;
  const start = performance.now();
  // Native events run outside React's test batch. act would coalesce the
  // adapter's update and a redundant transition and hide a second render.
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
  try {
    for (let i = 1; i <= 120; i++) scroll(i * 64);
  } finally {
    Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  }
  if (process.env.MEETILY_MEASURE_UI) console.log('Scroll:', { renders, keyCalls, ms: performance.now() - start });
  expect(root.root.findByProps({ id: 'segment-t120' })).toBeDefined();
  expect(root.root.findAllByProps({ id: 'segment-t0' })).toHaveLength(0);
  expect(renders).toBe(120);
  expect(keyCalls).toBe(120);
});

test('playback ticks keep measurements and callback targets; playback follow moves at turn boundaries', () => {
  const segments = lines(3000);
  const onSeek = mock((_time: number, _id: string) => {});
  const listeners = new Set<() => void>();
  let seconds = 0;
  const playbackClock = {
    getSnapshot: () => seconds,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
  };
  const sample = (time: number) => act(() => {
    seconds = time;
    listeners.forEach(notify => notify());
  });
  const props = { segments, onSeek, playbackClock, followPlayback: true };
  show(props);
  viewport.scrollTo.mockClear();
  renders = keyCalls = 0;
  const start = performance.now();
  for (let i = 1; i <= 120; i++) sample(i / 100);
  if (process.env.MEETILY_MEASURE_UI) console.log('Playback:', { renders, keyCalls, ms: performance.now() - start });
  expect(viewport.scrollTo).not.toHaveBeenCalled();
  expect(renders).toBe(0);
  expect(keyCalls).toBe(0);
  root.root.findByProps({ 'aria-label': 'Play from 00:02' }).props.onClick();
  expect(onSeek).toHaveBeenCalledWith(2, 't1');
  sample(74);
  expect(renders).toBe(1);
  expect(viewport.scrollTop).toBe(37 * 64 - (640 - 64) / 2);
  show({ ...props, followPlayback: false });
  sample(80);
  expect(viewport.scrollTo).toHaveBeenCalledTimes(1);
});

test('relabeling merges live fragments without shifting cached heights to a different ID', () => {
  heights.set(1, 96);
  heights.set(3, 128);
  const segments = lines(30);
  show({ segments });
  const onSpeakerClick = mock((_speaker: string, _id: string, _anchor: HTMLElement) => {});
  const renamed = segments.map((line, i) => i === 1 ? { ...line, speaker: 'Speaker 1' } : line);
  show({ segments: renamed, onSpeakerClick, highlightSegmentId: 't1' });
  const items = virtualizer.getVirtualItems();
  expect(items[1]).toMatchObject({ index: 1, key: 't3', size: 128 });
  expect(items[2].start - items[1].start).toBe(128);
  const merged = root.root.findByProps({ id: 'segment-t0' });
  expect(merged.findByType('p').children).toEqual(['Line 0 Line 1 Line 2']);
  expect(merged.findByType('p').parent!.props.className).toContain('animate-af-flash');
  const anchor = {};
  merged.findByType('button').props.onClick({ currentTarget: anchor });
  expect(onSpeakerClick).toHaveBeenCalledWith('Speaker 1', 't0', anchor);
  expect(segments[1].speaker).toBe('You');
});

test('a replacement with the same row count updates the key mapping and seek handler', () => {
  const segments = lines(20);
  const onSeek = mock((_time: number, _id: string) => {});
  show({ segments, onSeek });
  const replacement = segments.map((line, i) => i === 1 ? { ...line, id: 'new', text: 'Replacement' } : line);
  const other = mock((_time: number, _id: string) => {});
  show({ segments: replacement, onSeek: other });
  expect(virtualizer.getVirtualItems()[1].key).toBe('new');
  root.root.findByProps({ 'aria-label': 'Play from 00:02' }).props.onClick();
  expect(other).toHaveBeenCalledWith(2, 'new');
  expect(onSeek).not.toHaveBeenCalled();
});

test('a long speaker run retains every member, normalizes only merged whitespace and seeks to its start', () => {
  const run = lines(1000).map((line, i) => ({
    ...line, speaker: 'Alice', text: ` \tLine  ${i}\n`, confidence: i === 100 ? 0.2 : 0.95,
  }));
  const segments = [...run, { ...run[0], id: 'separate', timestamp: 2002, endTime: 2003, text: '  Keep\tthis  ' }];
  const onSeek = mock((_time: number, _id: string) => {});
  const samples: number[] = [];
  for (let i = 0; i < (process.env.MEETILY_MEASURE_UI ? 11 : 1); i++) {
    const start = performance.now();
    show({ segments: [...segments], textMode: 'verbatim', highlightSegmentId: 't999', onSeek });
    samples.push(performance.now() - start);
  }
  if (process.env.MEETILY_MEASURE_UI) console.log('1,000-fragment render ms (2 warm-ups, 9 samples):', samples);
  const first = root.root.findByProps({ id: 'segment-t0' });
  expect(first.findByType('p').children).toEqual([run.map((_, i) => `Line ${i}`).join(' ')]);
  expect(first.findByType('p').parent!.props.className).toContain('animate-af-flash');
  first.findByProps({ 'aria-label': 'Play from 00:00' }).props.onClick();
  expect(onSeek).toHaveBeenCalledWith(0, 't0');
  expect(root.root.findByProps({ id: 'segment-separate' }).findByType('p').children).toEqual(['  Keep\tthis  ']);
  expect(run[0].text).toBe(' \tLine  0\n');
});

test('the merge boundary includes a 2.5 s gap and never joins overlapping speech or different speakers', () => {
  const segments = [
    { id: 'a', timestamp: 0, endTime: 0.5, speaker: 'You', text: '\tOne' },
    { id: 'b', timestamp: 3, endTime: 4, speaker: 'you', text: 'two  ' },
    { id: 'c', timestamp: 3.5, endTime: 5, speaker: 'You', text: ' Three' },
    { id: 'd', timestamp: 5, endTime: 6, speaker: 'You', text: ' four' },
    { id: 'e', timestamp: 6, endTime: 7, speaker: 'Alice', text: 'Five ' },
    { id: 'f', timestamp: 7, endTime: 8, speaker: 'Alice', text: 'six' },
  ];
  show({ segments, textMode: 'verbatim' });
  expect(root.root.findAllByType('p').map(node => node.children.join(''))).toEqual(['One two', 'Three four', 'Five six']);
  expect(segments.map(line => line.text)).toEqual(['\tOne', 'two  ', ' Three', ' four', 'Five ', 'six']);
});

test('speaker review keeps adjacent saved lines, current selection and each seek target', () => {
  const segments = lines(20).map((line, i) => ({ ...line, speaker: 'Alice', missingAudioTime: i === 2 }));
  const onSeek = mock((_time: number, _id: string) => {});
  show({ segments, reviewIndex: 1, onSeek });
  frame();
  const current = root.root.findByProps({ id: 'review-t1' });
  expect(current.props['aria-current']).toBe(true);
  current.findByProps({ 'aria-label': 'Play from 00:02' }).props.onClick();
  expect(onSeek).toHaveBeenCalledWith(2, 't1');
  expect(root.root.findByProps({ id: 'review-t2' }).findAllByType('button')).toHaveLength(0);
});

test('replaced search and paging callbacks cannot scroll or request work from an old frame', () => {
  const segments = lines(200);
  const onLoadMore = mock(() => {});
  show({ segments, hasMore: true, onLoadMore, highlightSegmentId: 't40' });
  viewport.scrollTo.mockClear();
  act(() => scroll(viewport.scrollHeight - viewport.clientHeight));
  show({ segments, highlightSegmentId: 't80' });
  intersect();
  frame();
  expect(onLoadMore).not.toHaveBeenCalled();
  expect(viewport.scrollTo).toHaveBeenCalledTimes(1);
  expect(viewport.scrollTop).toBe(80 * 64 - (640 - 64) / 2);
});

test('a summary refresh cannot replay a consumed jump, but leaving and returning to it can', () => {
  const segments = lines(300);
  const linked = { segments, highlightRequestKey: 'A:250', highlightSegmentId: 't250' };
  const readEarlier = () => {
    expect(viewport.scrollTop).toBe(15_712);
    // Deliver the original scroll event so TanStack can finish reconciling
    // its measured jump before the reader scrolls away.
    act(() => scroll(viewport.scrollTop));
    frame();
    act(() => scroll(640));
    viewport.scrollTo.mockClear();
  };
  show(linked);
  frame();
  readEarlier();
  for (const count of [100, 200, 300]) {
    show({ ...linked, segments: segments.slice(0, count), highlightSegmentId: count > 250 ? 't250' : null });
    frame();
  }
  expect(viewport.scrollTop).toBe(640);
  expect(viewport.scrollTo).not.toHaveBeenCalled();

  for (const away of [null, 'A:missing']) {
    show({ segments, highlightRequestKey: away, highlightSegmentId: null });
    show(linked);
    frame();
    expect(viewport.scrollTo).toHaveBeenCalledTimes(1);
    readEarlier();
  }
  show({ ...linked, highlightRequestKey: 'A:different-time' });
  frame();
  expect(viewport.scrollTop).toBe(15_712);
});

test('losing the target before its frame runs leaves the request pending', () => {
  const linked = { segments: lines(300), highlightRequestKey: 'A:250', highlightSegmentId: 't250' };
  show(linked);
  viewport.scrollTo.mockClear();
  show({ ...linked, segments: linked.segments.slice(0, 100), highlightSegmentId: null });
  frame();
  expect(viewport.scrollTo).not.toHaveBeenCalled();
  show(linked);
  frame();
  expect(viewport.scrollTo).toHaveBeenCalledTimes(1);
  expect(viewport.scrollTop).toBe(15_712);
});

test('the active footer and a near-bottom scroll both request pages; a scroll burst uses one frame', () => {
  const segments = lines(200);
  const onLoadMore = mock(() => {});
  show({ segments, hasMore: true, onLoadMore });
  intersect();
  expect(onLoadMore).toHaveBeenCalledTimes(1);
  act(() => {
    scroll(viewport.scrollHeight - viewport.clientHeight - 120);
    scroll(viewport.scrollHeight - viewport.clientHeight - 30);
  });
  frame();
  expect(onLoadMore).toHaveBeenCalledTimes(2);
});

test('merged growth and later row measurements keep the live tail pinned until the user scrolls away', () => {
  const live = { isRecording: true, disableAutoScroll: false, bottomInset: 150 };
  const segments = lines(9);
  show({ ...live, segments }, 640);
  const merged = [...segments, { ...lines(10)[9], speaker: 'Speaker 1', text: 'More words'.repeat(40) }];
  show({ ...live, segments: merged }, 880);
  act(() => resize?.());
  expect(root.root.findAllByProps({ id: 'segment-t9' })).toHaveLength(0);
  expect(viewport.scrollTop).toBe(240);
  // A manual scroll immediately after a write must win, even before the next frame.
  act(() => scroll(30));
  viewport.scrollHeight = 990;
  act(() => resize?.());
  expect(viewport.scrollTop).toBe(30);
  act(() => scroll(340));
  const next = [...merged, { ...lines(11)[10], speaker: 'You' }];
  show({ ...live, segments: next }, 1130);
  act(() => resize?.());
  expect(virtualizer.options.count).toBe(10);
  expect(viewport.scrollTop).toBe(490);
  viewport.scrollHeight += 170;
  act(() => resize?.());
  expect(viewport.scrollTop).toBe(660);
});

test('live heights survive the switch from nine wrapped turns to ten virtual rows', () => {
  const live = { isRecording: true, disableAutoScroll: false, bottomInset: 150 };
  const sizes = [112, 210, 157, 142, 203, 210, 248, 142, 248];
  sizes.forEach((size, index) => heights.set(index, size));
  const measured = sizes.reduce((sum, size) => sum + size, 0);
  show({ ...live, segments: lines(8) }, measured - sizes[8] + 206);
  show({ ...live, segments: lines(9) }, measured + 206);
  act(() => scroll(439));
  viewport.scrollTo.mockClear();
  // With only 64px estimates the browser clamps the scroll position before
  // the first ten absolute-positioned rows can be measured.
  show({ ...live, segments: lines(10) }, measured + 64 + 206);
  expect(virtualizer.getVirtualItems().slice(0, 9).map(item => item.size)).toEqual(sizes);
  expect(virtualizer.getTotalSize()).toBeGreaterThan(measured);
  expect(viewport.scrollTo).not.toHaveBeenCalled();
  expect(viewport.scrollTop).toBe(439);
});

test('a second measurement can arrive before the scroll event for the previous bottom', () => {
  show({ isRecording: true, disableAutoScroll: false, segments: lines(12) }, 640);
  viewport.scrollHeight = 1600;
  act(() => resize?.());
  expect(viewport.scrollTop).toBe(960);
  // Chrome reports the first scroll against the newly wrapped height.
  viewport.scrollHeight = 2200;
  act(() => scroll(960));
  act(() => resize?.());
  expect(viewport.scrollTop).toBe(1560);
  // Actual input can supersede any pending notification immediately.
  act(() => scroll(1360));
  viewport.scrollHeight += 300;
  act(() => resize?.());
  expect(viewport.scrollTop).toBe(1360);
});

test('reading inside a tall live turn anchors its text while fully scrolled past rows still compensate', () => {
  const live = { isRecording: true, disableAutoScroll: false, bottomInset: 150, segments: lines(12) };
  heights.set(11, 2000);
  show(live, 11 * 64 + 2000 + 206);
  const reading = 11 * 64 + 440;
  act(() => scroll(reading));
  viewport.scrollTo.mockClear();
  // TanStack receives a resized row before the wrapper's observer runs.
  act(() => virtualizer.resizeItem(11, 2386));
  viewport.scrollHeight += 386;
  act(() => resize?.());
  expect(viewport.scrollTo).not.toHaveBeenCalled();
  expect(viewport.scrollTop).toBe(reading);
  act(() => virtualizer.resizeItem(1, 88));
  expect(viewport.scrollTop).toBe(reading + 24);
  viewport.scrollHeight += 24;
  act(() => scroll(viewport.scrollHeight - viewport.clientHeight));
  viewport.scrollTo.mockClear();
  // While pinned, a partial scroll correction during a width change would
  // look like the reader scrolling away before the outer height settles.
  act(() => virtualizer.resizeItem(1, 188));
  act(() => virtualizer.resizeItem(11, 2812));
  expect(viewport.scrollTo).not.toHaveBeenCalled();
  viewport.scrollHeight += 100 + 426;
  act(() => resize?.());
  expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight);
});

test('pause holds position; Stop, disabled auto-scroll and unmount ignore late resizes', () => {
  const segments = lines(6);
  const live = { isRecording: true, disableAutoScroll: false, segments };
  for (const state of [{ isPaused: true }, { isStopping: true }, { isProcessing: true }, { isRecording: false }, { disableAutoScroll: true }]) {
    show(live, 640);
    const late = resize;
    expect(late).toBeDefined();
    show({ ...live, ...state }, 840);
    if ('isPaused' in state) act(() => resize?.());
    else expect(resize).toBeUndefined();
    act(() => late?.());
    expect(viewport.scrollTop).toBe(0);
  }
  show(live, 640);
  const late = resize;
  act(() => root.update(<></>));
  expect(resize).toBeUndefined();
  viewport.scrollHeight = 1000;
  act(() => late?.());
  expect(viewport.scrollTop).toBe(0);
});
