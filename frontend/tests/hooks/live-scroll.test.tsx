import React from 'react';
import { act, create } from 'react-test-renderer';
import { expect, test } from 'bun:test';
import { useAutoScroll } from '@/hooks/useAutoScroll';

function transcript() {
  const observers = new Set<() => void>();
  Object.assign(globalThis, {
    ResizeObserver: class {
      constructor(private notify: () => void) {}
      observe() { observers.add(this.notify); }
      disconnect() { observers.delete(this.notify); }
    },
  });
  let offset = 0;
  const viewport = new class extends EventTarget {
    clientHeight = 400;
    scrollHeight = 900;
    get scrollTop() { return offset; }
    set scrollTop(value: number) { offset = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); }
  }();
  const scroll = { current: viewport as unknown as HTMLDivElement };
  const content = { current: {} as HTMLDivElement };
  function View({ live, paused }: { live: boolean; paused: boolean }) {
    useAutoScroll(scroll, content, live, paused);
    return null;
  }
  let view!: ReturnType<typeof create>;
  act(() => { view = create(<View live paused={false} />); });
  const resize = () => { for (const notify of observers) notify(); };
  resize();
  return {
    viewport,
    observers,
    resize,
    readAt(top: number) {
      viewport.scrollTop = top;
      viewport.dispatchEvent(new Event('scroll'));
    },
    update(live: boolean, paused: boolean) {
      act(() => view.update(<View live={live} paused={paused} />));
      resize();
    },
    unmount() { act(() => view.unmount()); },
  };
}

test('a large merged turn and later virtual row measurements keep the last line clear', () => {
  const list = transcript();
  expect(list.viewport.scrollTop).toBe(500);
  list.viewport.scrollHeight += 620;
  list.resize();
  expect(list.viewport.scrollTop).toBe(1120);
  list.viewport.clientHeight -= 120;
  // The previous programmatic scroll arrives after layout changes again.
  list.viewport.dispatchEvent(new Event('scroll'));
  list.resize();
  expect(list.viewport.scrollTop).toBe(1240);
  list.unmount();
  expect(list.observers.size).toBe(0);
});

test('reading earlier turns survives new text, pause and resume until the reader returns to the bottom', () => {
  const list = transcript();
  list.readAt(310);
  list.viewport.scrollHeight += 500;
  list.resize();
  list.update(true, true);
  list.update(true, false);
  expect(list.viewport.scrollTop).toBe(310);
  list.readAt(980);
  list.viewport.scrollHeight += 360;
  list.resize();
  expect(list.viewport.scrollTop).toBe(1360);
  list.unmount();
});

test('paused growth waits for resume, and an inactive view releases ownership before a new call', () => {
  const list = transcript();
  list.update(true, true);
  list.viewport.scrollHeight += 400;
  list.resize();
  expect(list.viewport.scrollTop).toBe(500);
  list.update(true, false);
  expect(list.viewport.scrollTop).toBe(900);
  list.readAt(120);
  list.update(false, false);
  expect(list.observers.size).toBe(0);
  list.viewport.scrollHeight += 240;
  list.resize();
  expect(list.viewport.scrollTop).toBe(120);
  list.update(true, false);
  expect(list.viewport.scrollTop).toBe(1140);
  list.unmount();
});
