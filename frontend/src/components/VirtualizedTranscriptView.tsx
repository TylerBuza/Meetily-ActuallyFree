'use client';

/**
 * The transcript renderer for both the live recorder and the meeting page.
 *
 * Rows are virtualized with @tanstack/react-virtual so multi-hour meetings
 * stay responsive: only visible turns are mounted. Consecutive lines from one
 * speaker merge into a single turn (live VAD emits many short fragments).
 *
 * On the meeting page the view is linked to playback: the turn being played
 * is highlighted (and followed if asked), timestamps seek the audio, speaker
 * names open a person card, and a search hit can be flashed into view.
 *
 * ⚠️ Speaker labels only appear if every converter copies `speaker`:
 *   1. `app/_components/TranscriptPanel.tsx`            (live)
 *   2. `components/MeetingDetails/TranscriptPanel.tsx`  (non-paginated)
 *   3. `hooks/usePaginatedTranscripts.ts`               (paginated)
 */

import { memo, useCallback, useEffect, useMemo, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { motion } from 'framer-motion';
import { GitMerge, Mic, Play } from 'lucide-react';
import { useAutoScroll } from '@/hooks/useAutoScroll';
import { useTranscriptStreaming } from '@/hooks/useTranscriptStreaming';
import { useUserName } from '@/hooks/useUserName';
import { TranscriptSegmentData } from '@/types';
import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';
import { cleanTranscriptText } from '@/lib/labs';
import { displaySpeaker, isUserSpeaker, speakerColor, speakerColorIndexMap, speakerColorValue, speakerDot, speakerKey } from '@/utils/speakerUtils';

/**
 * How line text is shown. `tidy` drops filler words (the default); with Labs
 * clean transcript on, the meeting page switches between `clean` (fillers
 * and stutters dropped) and `verbatim` (every word). Saved text never changes.
 */
export type TranscriptTextMode = 'tidy' | 'clean' | 'verbatim';

export interface VirtualizedTranscriptViewProps {
  segments: TranscriptSegmentData[];
  isRecording?: boolean;
  isPaused?: boolean;
  isProcessing?: boolean;
  isStopping?: boolean;
  /** Typewriter effect for the newest live line. */
  enableStreaming?: boolean;
  showConfidence?: boolean;
  /** Never auto-scroll (the meeting page scrolls on the user's terms). */
  disableAutoScroll?: boolean;

  hasMore?: boolean;
  isLoadingMore?: boolean;
  totalCount?: number;
  loadedCount?: number;
  onLoadMore?: () => void;

  /** Clicking a speaker name. Receives the element to anchor a card on. */
  onSpeakerClick?: (speaker: string, segmentId: string, anchor: HTMLElement) => void;
  /** Fallbacks used when `onSpeakerClick` is not given. */
  onRenameSpeaker?: (speaker: string, segmentId: string) => void;
  onMergeSpeaker?: (speaker: string) => void;

  /** Playback position in seconds; the matching turn is highlighted. */
  playbackTime?: number | null;
  /** Keep the playing turn in view. */
  followPlayback?: boolean;
  /** Timestamp clicked. */
  onSeek?: (seconds: number, segmentId: string) => void;
  /** In speaker review every saved line has its own seek target and selection. */
  reviewIndex?: number;
  /** Scroll to and briefly flash the turn containing this line. */
  highlightSegmentId?: string | null;
  /** Identity of a navigation even while its paginated target is absent. */
  highlightRequestKey?: string | null;
  /** Empty state for the idle recorder (it shows its own home content). */
  emptyState?: React.ReactNode;
  /** Space kept clear under the last line, e.g. for a floating control bar (px). */
  bottomInset?: number;
  textMode?: TranscriptTextMode;
  /** Colour slot per speaker key (speakerColorIndexMap). Worked out from the lines when not given. */
  colorIndices?: Map<string, number>;
}

const VIRTUALIZATION_THRESHOLD = 10;

interface Turn extends TranscriptSegmentData {
  memberIds: string[];
}

function clock(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds)) return '--:--';
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

const FILLERS = /\b(?:uh|um|er|ah|hmm|hm|eh)\b[,\s]*/gi;

function cleanFillers(text: string): string {
  return text.replace(FILLERS, ' ').replace(/\s+/g, ' ').trim();
}

function shownText(text: string, mode: TranscriptTextMode): string {
  if (mode === 'verbatim') return text;
  return mode === 'clean' ? cleanTranscriptText(text) : cleanFillers(text);
}

/** One turn per speaker run, joining fragments up to 2.5s apart. */
function mergeTurns(segments: TranscriptSegmentData[], maxGapSecs = 2.5): Turn[] {
  const out: Turn[] = [];
  // Normalize a merged turn once. Rescanning its growing prefix after each
  // fragment made a long, uninterrupted speaker run quadratic.
  const fragments: string[] = [];
  const finishTurn = () => {
    if (!fragments.length) return;
    out[out.length - 1].text = fragments.join(' ').replace(/\s+/g, ' ').trim();
    fragments.length = 0;
  };
  for (const segment of segments) {
    const last = out[out.length - 1];
    const lastEnd = last?.endTime ?? last?.timestamp ?? 0;
    const gap = segment.timestamp - lastEnd;
    if (last && speakerKey(last.speaker) === speakerKey(segment.speaker) && gap >= 0 && gap <= maxGapSecs) {
      if (!fragments.length) fragments.push(last.text);
      fragments.push(segment.text);
      last.endTime = segment.endTime ?? segment.timestamp;
      last.memberIds.push(segment.id);
      if (segment.confidence != null) last.confidence = Math.min(last.confidence ?? 1, segment.confidence);
    } else {
      finishTurn();
      out.push({ ...segment, memberIds: [segment.id] });
    }
  }
  finishTurn();
  return out;
}

function activeTurnIndex(turns: Turn[], time: number | null | undefined): number {
  if (time == null || turns.length === 0) return -1;
  let lo = 0;
  let hi = turns.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (turns[mid].timestamp <= time + 0.05) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (found === -1) return -1;
  const turn = turns[found];
  const end = turn.endTime ?? turn.timestamp;
  // Between turns, keep the last one lit until the next starts.
  return time <= end + 4 || found === turns.length - 1 || turns[found + 1].timestamp > time ? found : -1;
}

const TurnRow = memo(function TurnRow({
  turn,
  text,
  textMode,
  colorIndex,
  isStreaming,
  userName,
  active,
  flash,
  reviewing,
  onSpeakerClick,
  onRenameSpeaker,
  onMergeSpeaker,
  onSeek,
}: {
  turn: Turn;
  text: string;
  textMode: TranscriptTextMode;
  /** The speaker's colour slot in this meeting, kept through renames. */
  colorIndex?: number;
  isStreaming: boolean;
  userName: string;
  active: boolean;
  flash: boolean;
  reviewing: boolean;
  onSpeakerClick?: VirtualizedTranscriptViewProps['onSpeakerClick'];
  onRenameSpeaker?: VirtualizedTranscriptViewProps['onRenameSpeaker'];
  onMergeSpeaker?: VirtualizedTranscriptViewProps['onMergeSpeaker'];
  onSeek?: VirtualizedTranscriptViewProps['onSeek'];
}) {
  const speaker = turn.speaker;
  const isYou = isUserSpeaker(speaker);
  const label = speaker ? (reviewing ? speaker : displaySpeaker(speaker, userName)) : '';
  const shown = shownText(text, textMode) || (text.trim() === '' ? '[Silence]' : text);
  const clickable = !!speaker && (!!onSpeakerClick || !!onRenameSpeaker);

  return (
    <div id={`${reviewing ? 'review' : 'segment'}-${turn.id}`} aria-current={reviewing && active || undefined} className={cn('flex pb-3', isYou ? 'justify-end pl-8' : 'justify-start pr-8')}>
      <div className={cn('flex min-w-0 max-w-[92%] flex-col gap-1', isYou ? 'items-end' : 'items-start')}>
        <div className={cn('flex items-center gap-2', isYou && 'flex-row-reverse')}>
          <span aria-hidden className={cn('h-2 w-2 shrink-0 rounded-full', speakerDot(speaker, colorIndex))} />
          {speaker && (
            <span className="group/speaker flex items-center gap-1">
              {clickable ? (
                <button
                  type="button"
                  onClick={(event) =>
                    onSpeakerClick ? onSpeakerClick(speaker, turn.id, event.currentTarget) : onRenameSpeaker?.(speaker, turn.id)
                  }
                  className={cn(
                    'rounded px-0.5 text-xs font-semibold transition-colors hover:bg-af-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent/60',
                    speakerColor(speaker, colorIndex),
                  )}
                >
                  {label}
                </button>
              ) : (
                <span className={cn('text-xs font-semibold', speakerColor(speaker, colorIndex))}>{label}</span>
              )}
              {!onSpeakerClick && onMergeSpeaker && (
                <button
                  type="button"
                  onClick={() => onMergeSpeaker(speaker)}
                  aria-label={`Merge ${label} into another speaker`}
                  className="rounded p-0.5 text-af-text-4 opacity-0 transition-opacity hover:text-af-accent group-hover/speaker:opacity-100"
                >
                  <GitMerge size={12} />
                </button>
              )}
            </span>
          )}
          {turn.missingAudioTime ? (
            <span className="text-xs text-af-text-4">No timestamp</span>
          ) : onSeek ? (
            <button
              type="button"
              onClick={() => onSeek(turn.timestamp, turn.id)}
              className="inline-flex shrink-0 items-center gap-1 rounded px-1 text-[11px] tabular-nums text-af-text-4 transition-colors hover:bg-af-hover hover:text-af-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent/60"
              aria-label={`Play from ${clock(turn.timestamp)}`}
            >
              {reviewing && <Play size={13} aria-hidden />}{clock(turn.timestamp)}
            </button>
          ) : (
            <span className="text-[11px] tabular-nums text-af-text-4">{clock(turn.timestamp)}</span>
          )}
        </div>
        <div
          className={cn(
            'rounded-2xl border px-3.5 py-2 transition-[box-shadow,border-color,background-color] duration-200 motion-reduce:transition-none',
            // Others' bubbles carry a faint wash of their colour (globals.css).
            isYou ? 'rounded-tr-md border-af-accent/25 bg-af-accent/[0.12]' : 'af-speaker-bubble rounded-tl-md',
            active && 'border-af-accent/60 shadow-[0_0_0_3px_rgb(var(--af-accent-rgb)/0.14)]',
            flash && 'motion-safe:animate-af-flash motion-reduce:ring-2 motion-reduce:ring-af-accent/60',
          )}
          style={isYou ? undefined : ({ '--chip': speakerColorValue(speaker, colorIndex) } as React.CSSProperties)}
        >
          <p className={cn('text-sm leading-relaxed text-af-text', isStreaming && 'opacity-80')}>{shown}</p>
        </div>
      </div>
    </div>
  );
});

export const VirtualizedTranscriptView = memo(function VirtualizedTranscriptView({
  segments,
  playbackTime,
  ...props
}: VirtualizedTranscriptViewProps) {
  const reviewing = props.reviewIndex !== undefined;
  const turns = useMemo(() => reviewing
    ? segments.map(segment => ({ ...segment, memberIds: [segment.id] }))
    : mergeTurns(segments), [segments, reviewing]);
  // The audio clock ticks every frame. The list only needs to know when
  // playback crosses into a different turn.
  return <TurnList {...props} turns={turns} activeIndex={activeTurnIndex(turns, playbackTime)} />;
});

type TurnListProps = Omit<VirtualizedTranscriptViewProps, 'segments' | 'playbackTime'> & {
  turns: Turn[];
  activeIndex: number;
};

const TurnList = memo(function TurnList({
  turns,
  activeIndex,
  isRecording = false,
  isPaused = false,
  isProcessing = false,
  isStopping = false,
  enableStreaming = false,
  disableAutoScroll = false,
  hasMore = false,
  isLoadingMore = false,
  totalCount = 0,
  loadedCount = 0,
  onLoadMore,
  onSpeakerClick,
  onRenameSpeaker,
  onMergeSpeaker,
  followPlayback = false,
  onSeek,
  highlightSegmentId,
  highlightRequestKey = highlightSegmentId,
  reviewIndex,
  emptyState,
  bottomInset = 0,
  textMode = 'tidy',
  colorIndices: givenColorIndices,
}: TurnListProps) {
  const userName = useUserName();
  const reviewing = reviewIndex !== undefined;
  // One colour per speaker in first-spoken order, so a renamed speaker keeps theirs.
  const colorIndices = useMemo(
    () => givenColorIndices ?? speakerColorIndexMap(turns.map((turn) => turn.speaker ?? '').filter(Boolean)),
    [givenColorIndices, turns],
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const loadMoreTriggerRef = useRef<HTMLDivElement>(null);

  // TanStack's React adapter already renders on range changes. It rebuilds
  // every measurement when getItemKey changes. Keep that callback stable on
  // scroll and playback, but update the ID mapping when a relabel merges rows.
  const getItemKey = useCallback((index: number) => turns[index]?.id ?? index, [turns]);
  const virtualizer = useVirtualizer({
    count: turns.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 64,
    getItemKey,
    overscan: 10,
  });

  const recorder = isRecording || isStopping || isProcessing;
  // Measure the first nine recorder rows in normal flow, with the same
  // spacing as the virtual rows. Otherwise switching to ten 64px estimates
  // can shrink the scroll range and clamp the reader back to the start.
  const totalSize = virtualizer.getTotalSize();
  const live = isRecording && !isPaused && !isStopping && !isProcessing;
  const followingTail = useAutoScroll({ scrollRef, contentRef, enabled: live && !disableAutoScroll });
  useEffect(() => {
    if (!recorder) return;
    // While following, a partial correction during reflow looks like a
    // manual scroll away from the bottom. Leave it to the content observer.
    // Otherwise, text appended inside a tall visible turn must stay anchored.
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, list) =>
      !followingTail.current && item.end <= (list.scrollOffset ?? 0);
    return () => {
      virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined;
    };
  }, [recorder, virtualizer, followingTail]);

  const { streamingSegmentId, getDisplayText, reducedMotion } = useTranscriptStreaming(
    turns, live, enableStreaming,
  );
  const useVirtualization = turns.length >= VIRTUALIZATION_THRESHOLD;
  const flashIndex = useMemo(
    () => (highlightSegmentId ? turns.findIndex((turn) => turn.memberIds.includes(highlightSegmentId)) : -1),
    [turns, highlightSegmentId],
  );

  const scrollToTurn = useCallback((index: number) => {
    if (!turns[index]) return;
    if (useVirtualization) {
      virtualizer.scrollToIndex(index, { align: 'center' });
    } else {
      document.getElementById(`${reviewing ? 'review' : 'segment'}-${turns[index].id}`)?.scrollIntoView({
        block: reviewing ? 'nearest' : 'center', behavior: reducedMotion ? 'auto' : 'smooth',
      });
    }
  }, [turns, useVirtualization, virtualizer, reviewing, reducedMotion]);

  const selectedId = reviewIndex === undefined ? undefined : turns[reviewIndex]?.id;
  useEffect(() => {
    if (reviewIndex === undefined || !selectedId) return;
    const frame = requestAnimationFrame(() => scrollToTurn(reviewIndex));
    return () => cancelAnimationFrame(frame);
  }, [reviewIndex, selectedId, scrollToTurn]);

  // Follow playback.
  const lastFollowed = useRef(-1);
  useEffect(() => {
    if (!followPlayback || activeIndex < 0) {
      lastFollowed.current = -1;
      return;
    }
    if (activeIndex === lastFollowed.current) return;
    lastFollowed.current = activeIndex;
    scrollToTurn(activeIndex);
  }, [followPlayback, activeIndex, scrollToTurn]);

  // A page refresh can drop and then restore the target. Only a different
  // request re-arms the jump, even if the new request never finds a row.
  const consumedRequest = useRef<string | null>(null);
  useEffect(() => {
    if (consumedRequest.current === highlightRequestKey) return;
    consumedRequest.current = null;
    if (!highlightRequestKey || flashIndex < 0) return;
    const frame = requestAnimationFrame(() => {
      consumedRequest.current = highlightRequestKey;
      scrollToTurn(flashIndex);
    });
    return () => cancelAnimationFrame(frame);
  }, [highlightRequestKey, flashIndex, scrollToTurn]);

  // Infinite scroll.
  useEffect(() => {
    if (!onLoadMore || !hasMore || isLoadingMore || isRecording || turns.length === 0) return;
    const trigger = loadMoreTriggerRef.current;
    if (!trigger) return;
    let active = true;
    const observer = new IntersectionObserver(
      (entries) => {
        if (active && entries[0]?.isIntersecting) onLoadMore();
      },
      { root: null, rootMargin: '100px', threshold: 0 },
    );
    observer.observe(trigger);
    return () => {
      active = false;
      observer.disconnect();
    };
  }, [hasMore, isLoadingMore, onLoadMore, isRecording, turns.length]);

  useEffect(() => {
    if (!onLoadMore || !hasMore || isLoadingMore || isRecording) return;
    const element = scrollRef.current;
    if (!element) return;
    let frame: number | null = null;
    const onScroll = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        const { scrollTop, scrollHeight, clientHeight } = element;
        if (scrollHeight - scrollTop - clientHeight < 200) onLoadMore();
      });
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      element.removeEventListener('scroll', onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [onLoadMore, hasMore, isLoadingMore, isRecording]);

  const row = (turn: Turn, index: number) => (
    <TurnRow
      turn={turn}
      text={getDisplayText(turn)}
      textMode={textMode}
      colorIndex={turn.speaker ? colorIndices.get(speakerKey(turn.speaker)) : undefined}
      isStreaming={streamingSegmentId === turn.id}
      userName={userName}
      active={index === (reviewIndex ?? activeIndex)}
      reviewing={reviewing}
      flash={index === flashIndex}
      onSpeakerClick={onSpeakerClick}
      onRenameSpeaker={onRenameSpeaker}
      onMergeSpeaker={onMergeSpeaker}
      onSeek={onSeek}
    />
  );

  const footer = (
    <>
      {(hasMore || isLoadingMore) && !isRecording && turns.length > 0 && (
        <div ref={loadMoreTriggerRef} className="mt-2 flex items-center justify-center py-4">
          {isLoadingMore ? (
            <span className="flex items-center gap-2 text-xs text-af-text-3">
              <Spinner className="h-4 w-4" /> Loading more…
            </span>
          ) : hasMore && totalCount > 0 ? (
            <span className="text-xs text-af-text-4">
              Showing {loadedCount} of {totalCount} lines
            </span>
          ) : null}
        </div>
      )}
      {!isStopping && isRecording && !isProcessing && turns.length > 0 && (
        <div className="mb-2 mt-4 flex min-h-[1.25rem] items-center gap-2 text-af-text-3">
          {isPaused ? (
            <span className="text-xs text-af-warning">Paused</span>
          ) : (
            <>
              <span className="h-2 w-2 motion-safe:animate-af-breathe rounded-full bg-af-accent" />
              <span className="text-xs">Listening…</span>
            </>
          )}
        </div>
      )}
    </>
  );

  // Native anchoring can reapply the old footer offset as final text
  // arrives after Stop. The recorder already handles both kinds of scroll.
  return (
    <div
      ref={scrollRef}
      className="flex h-full flex-col overflow-y-auto px-4 py-3"
      style={{ scrollPaddingBottom: bottomInset || undefined, overflowAnchor: recorder ? 'none' : undefined }}
    >
      <div ref={contentRef} className={isRecording ? 'pb-4 pt-2' : ''} style={bottomInset ? { paddingBottom: bottomInset } : undefined}>
        {turns.length === 0 ? (
          isRecording ? (
            <motion.div initial={reducedMotion ? false : { opacity: 0 }} animate={{ opacity: 1 }} className="mt-16 flex flex-col items-center text-center">
              <span className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-af-accent/[0.12] text-af-accent">
                <Mic className={cn('h-4 w-4', !isPaused && 'motion-safe:animate-af-breathe')} />
              </span>
              <p className="text-sm font-medium text-af-text">{isPaused ? 'Recording paused' : 'Listening for speech…'}</p>
              <p className="mt-1 text-xs text-af-text-3">{isPaused ? 'Resume to keep transcribing.' : 'Lines appear here as people talk.'}</p>
            </motion.div>
          ) : (
            emptyState ?? <p className="mt-10 text-center text-sm text-af-text-3">No transcript yet.</p>
          )
        ) : useVirtualization ? (
          <>
            <div style={{ height: totalSize, width: '100%', position: 'relative' }}>
              {virtualizer.getVirtualItems().map((item) => {
                const turn = turns[item.index];
                return (
                  <div
                    key={turn.id}
                    data-index={item.index}
                    ref={virtualizer.measureElement}
                    style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }}
                  >
                    {row(turn, item.index)}
                  </div>
                );
              })}
            </div>
            {footer}
          </>
        ) : (
          <>
            <div className={recorder ? undefined : 'space-y-1'}>
              {turns.map((turn, index) => (
                <motion.div
                  key={turn.id}
                  data-index={recorder ? index : undefined}
                  ref={recorder ? virtualizer.measureElement : undefined}
                  initial={reducedMotion ? false : { opacity: 0, y: 5 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.15 }}
                >
                  {row(turn, index)}
                </motion.div>
              ))}
            </div>
            {footer}
          </>
        )}
      </div>
    </div>
  );
});
