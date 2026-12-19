import { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import type { TranscriptSegmentData } from '@/types';

const INTERVAL_MS = 15;
const DURATION_MS = 800;
const INITIAL_CHARS = 5;
const useBeforePaint = typeof window === 'undefined' ? useEffect : useLayoutEffect;

interface StreamingSegment {
  id: string;
  fullText: string;
  visibleLength: number;
}

function revealPrefix(text: string, length: number) {
  // Slice counts UTF-16 units. Include the low surrogate if a frame
  // would end halfway through an emoji or supplementary CJK character.
  const last = text.codePointAt(length - 1) ?? 0;
  return text.slice(0, last > 0xffff ? length + 1 : length);
}

/** Only a newly arrived live turn gets a typewriter reveal. */
export function useTranscriptStreaming(
  segments: (TranscriptSegmentData & { memberIds?: string[] })[],
  isRecording: boolean,
  enableStreaming: boolean
) {
  const preference = useMemo(() => typeof window === 'undefined'
    ? undefined : window.matchMedia?.('(prefers-reduced-motion: reduce)'), []);
  const [reducedMotion, setReducedMotion] = useState(preference?.matches ?? false);
  useEffect(() => {
    if (!preference) return;
    const update = () => setReducedMotion(preference.matches);
    preference.addEventListener?.('change', update);
    update();
    return () => preference.removeEventListener?.('change', update);
  }, [preference]);

  const [reveal, setReveal] = useState<StreamingSegment | null>(null);
  const previous = useRef<{ turnId?: string; lineId?: string }>({});
  const latest = segments[segments.length - 1];
  const id = latest?.id;
  const lineId = latest?.memberIds?.at(-1) ?? id;
  const fullText = latest?.text ?? '';
  const enabled = isRecording && enableStreaming && !reducedMotion;

  // Depend on the tail's values: rebuilding the array (e.g. after a rename)
  // must not cancel an unchanged reveal. A merged turn keeps its first ID;
  // show the entire updated text immediately instead of replaying a prefix.
  useBeforePaint(() => {
    // A speaker edit can join or split the last turns while the last source
    // line stays the same. Those words have already been displayed.
    const isNew = id !== previous.current.turnId && lineId !== previous.current.lineId;
    previous.current = { turnId: id, lineId };
    if (!enabled || !isNew || !id || fullText.length <= INITIAL_CHARS || typeof requestAnimationFrame !== 'function') {
      setReveal(null);
      return;
    }

    setReveal({ id, fullText, visibleLength: INITIAL_CHARS });
    const ticks = Math.floor(DURATION_MS / INTERVAL_MS);
    const charsPerTick = Math.max(2, Math.ceil((fullText.length - INITIAL_CHARS) / ticks));
    const start = performance.now();
    let previousTick = 0;
    let frame: number | null;
    const update = (now: number) => {
      if (frame === null) return;
      // A delayed frame catches up to elapsed time, including after a hidden tab.
      const tick = Math.floor((now - start) / INTERVAL_MS);
      const visibleLength = INITIAL_CHARS + tick * charsPerTick;
      if (visibleLength >= fullText.length) {
        frame = null;
        setReveal(null);
        return;
      }
      if (tick > previousTick) {
        previousTick = tick;
        setReveal({ id, fullText, visibleLength });
      }
      frame = requestAnimationFrame(update);
    };
    frame = requestAnimationFrame(update);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    };
  }, [enabled, id, lineId, fullText]);

  // Reject stale state during render too, before the previous effect cleans up.
  const active = enabled && reveal && reveal.id === id && reveal.fullText === fullText ? reveal : null;
  return {
    reducedMotion,
    streamingSegmentId: active?.id ?? null,
    getDisplayText: (segment: TranscriptSegmentData) =>
      active && active.id === segment.id && active.fullText === segment.text
        ? revealPrefix(segment.text, active.visibleLength)
        : segment.text,
  };
}
