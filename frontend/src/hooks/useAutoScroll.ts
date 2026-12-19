import { useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * Follow the live transcript until the reader scrolls away. Measure proximity
 * on scroll, before the next render: one new paragraph can exceed the entire
 * threshold, and a merged turn can grow without changing the row count.
 */
export function useAutoScroll(
  viewport: RefObject<HTMLDivElement>,
  content: RefObject<HTMLDivElement>,
  live: boolean,
  paused: boolean,
) {
  const following = useRef(true);

  useLayoutEffect(() => {
    const scroller = viewport.current;
    const list = content.current;
    if (!live) {
      following.current = true;
      return;
    }
    if (!scroller || !list) return;

    let lastFollowTop: number | undefined;
    let disposed = false;
    const onScroll = () => {
      // A second resize can land between our write and its deferred scroll
      // event. The gap at that point belongs to the next layout, not a gesture.
      const ownScroll = lastFollowTop !== undefined && Math.abs(scroller.scrollTop - lastFollowTop) < 1;
      lastFollowTop = undefined;
      if (ownScroll) return;
      following.current = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 48;
    };
    const follow = () => {
      if (disposed || !following.current || paused) return;
      scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      lastFollowTop = scroller.scrollTop;
    };

    // The initial notification runs after the virtualizer attaches and sets its
    // initial offset. Later notifications cover wrapping and panel resizing.
    const observer = new ResizeObserver(follow);
    observer.observe(list);
    observer.observe(scroller);
    // Capture runs before the virtualizer mounts and measures newly visible
    // rows. At the bottom that measurement can change scrollHeight by pages.
    scroller.addEventListener('scroll', onScroll, { passive: true, capture: true });
    return () => {
      disposed = true;
      observer.disconnect();
      scroller.removeEventListener('scroll', onScroll, true);
    };
  }, [viewport, content, live, paused]);

  return following;
}
