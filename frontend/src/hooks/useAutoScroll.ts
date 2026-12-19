import { useEffect, useRef, type RefObject } from 'react';

interface UseAutoScrollProps {
  scrollRef: RefObject<HTMLDivElement>;
  contentRef: RefObject<HTMLDivElement>;
  enabled: boolean;
}

const SCROLL_THRESHOLD = 100; // pixels from the live tail

/** Follow the live transcript while the reader stays near the bottom. */
export function useAutoScroll({ scrollRef, contentRef, enabled }: UseAutoScrollProps) {
  const following = useRef(false);
  useEffect(() => {
    const viewport = scrollRef.current;
    const content = contentRef.current;
    if (!enabled || !viewport || !content) return;

    // Remember the reader's position *before* growth. Even one merged line
    // can add more than the threshold without changing the turn count.
    let pendingBottom: number | null = null;
    const trackPosition = () => {
      const top = viewport.scrollTop;
      // Another measurement can land before Chrome delivers our own scroll
      // event. Ignore only that offset; an intervening manual scroll wins.
      const ownScroll = pendingBottom !== null && Math.abs(top - pendingBottom) < 1;
      pendingBottom = null;
      if (!ownScroll) following.current = viewport.scrollHeight - viewport.clientHeight - top <= SCROLL_THRESHOLD;
    };
    trackPosition();
    viewport.addEventListener('scroll', trackPosition, { passive: true });

    // The inner wrapper includes the virtualizer's measured height, footer and
    // space for the floating controls. Recheck after wrapping or measurement,
    // without a delayed scroll that could override a subsequent manual one.
    const observer = new ResizeObserver(() => {
      if (!following.current) return;
      const bottom = viewport.scrollHeight - viewport.clientHeight;
      if (viewport.scrollTop < bottom) {
        pendingBottom = bottom;
        viewport.scrollTop = bottom;
      }
    });
    observer.observe(content);
    observer.observe(viewport);
    return () => {
      following.current = false;
      observer.disconnect();
      viewport.removeEventListener('scroll', trackPosition);
    };
  }, [scrollRef, contentRef, enabled]);
  return following;
}
