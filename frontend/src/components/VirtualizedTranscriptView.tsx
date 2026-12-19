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
 * Keep `speaker` on the live (LiveSession), saved (meeting-details) and
 * paginated (usePaginatedTranscripts) conversions.
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { GitMerge, Mic, Play } from 'lucide-react';
import { useAutoScroll } from '@/hooks/useAutoScroll';
import type { PlaybackClock } from '@/hooks/useMeetingAudio';
import { scrollBehavior } from '@/lib/motion';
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

  /** The matching turn is highlighted while playing or after a seek. */
  playbackClock?: PlaybackClock;
  /** Keep the playing turn in view. */
  followPlayback?: boolean;
  /** Timestamp clicked. */
  onSeek?: (seconds: number, segmentId: string) => void;
  /** In speaker review every saved line has its own seek target and selection. */
  reviewIndex?: number;
  /** Scroll to and briefly flash the turn containing this line. */
  highlightSegmentId?: string | null;
  /** Identity of a link, even while its target is absent during pagination or refresh. */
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
const noPlayback = () => () => {};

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
  id,
  speaker,
  text,
  timestamp,
  missingAudioTime,
  textMode,
  colorIndex,
  userName,
  active,
  flash,
  reviewing,
  onSpeakerClick,
  onRenameSpeaker,
  onMergeSpeaker,
  onSeek,
}: {
  id: string;
  speaker?: string;
  text: string;
  timestamp: number;
  missingAudioTime?: boolean;
  textMode: TranscriptTextMode;
  /** The speaker's colour slot in this meeting, kept through renames. */
  colorIndex?: number;
  userName: string;
  active: boolean;
  flash: boolean;
  reviewing: boolean;
  onSpeakerClick?: VirtualizedTranscriptViewProps['onSpeakerClick'];
  onRenameSpeaker?: VirtualizedTranscriptViewProps['onRenameSpeaker'];
  onMergeSpeaker?: VirtualizedTranscriptViewProps['onMergeSpeaker'];
  onSeek?: VirtualizedTranscriptViewProps['onSeek'];
}) {
  const isYou = isUserSpeaker(speaker);
  const label = speaker ? (reviewing ? speaker : displaySpeaker(speaker, userName)) : '';
  const shown = shownText(text, textMode) || (text.trim() === '' ? '[Silence]' : text);
  const clickable = !!speaker && (!!onSpeakerClick || !!onRenameSpeaker);

  return (
    <div id={`${reviewing ? 'review' : 'segment'}-${id}`} aria-current={active || undefined} className="pb-1.5">
      <div
        className={cn(
          'group/turn min-w-0 rounded-lg border px-3 py-2 transition-colors duration-150',
          active
            ? 'border-af-accent/60 bg-af-accent/[0.12]'
            : 'af-speaker-bubble border-transparent hover:bg-af-hover focus-within:bg-af-hover',
          flash && 'animate-af-flash',
        )}
        style={{ '--chip': isYou ? 'var(--af-accent)' : speakerColorValue(speaker, colorIndex) } as React.CSSProperties}
      >
        <div className="flex min-w-0 items-center gap-2">
          <span aria-hidden className={cn('h-[7px] w-[7px] shrink-0 rounded-full', speakerDot(speaker, colorIndex))} />
          {speaker && (
            <span className="flex min-w-0 items-center gap-1">
              {clickable ? (
                <button
                  type="button"
                  onClick={(event) =>
                    onSpeakerClick ? onSpeakerClick(speaker, id, event.currentTarget) : onRenameSpeaker?.(speaker, id)
                  }
                  className={cn(
                    'truncate rounded-sm text-[13px] font-semibold underline-offset-[3px] hover:underline',
                    speakerColor(speaker, colorIndex),
                  )}
                >
                  {label}
                </button>
              ) : (
                <span className={cn('truncate text-[13px] font-semibold', speakerColor(speaker, colorIndex))}>{label}</span>
              )}
              {!onSpeakerClick && onMergeSpeaker && (
                <button
                  type="button"
                  onClick={() => onMergeSpeaker(speaker)}
                  aria-label={`Merge ${label} into another speaker`}
                  className="shrink-0 rounded p-1 text-af-text-3 opacity-0 transition-opacity hover:text-af-accent focus-visible:opacity-100 group-hover/turn:opacity-100"
                >
                  <GitMerge size={12} />
                </button>
              )}
            </span>
          )}
          {missingAudioTime ? (
            <span className="ml-auto shrink-0 text-xs text-af-text-3">No timestamp</span>
          ) : onSeek ? (
            <button
              type="button"
              onClick={() => onSeek(timestamp, id)}
              className={cn(
                'ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-sm px-1.5 py-0.5 text-xs font-medium tabular-nums hover:bg-af-accent/10 hover:text-af-accent',
                active ? 'text-af-accent' : 'text-af-text-3',
              )}
              aria-label={`Play from ${clock(timestamp)}`}
            >
              <Play size={11} fill="currentColor" aria-hidden />{clock(timestamp)}
            </button>
          ) : (
            <span className="ml-auto text-xs tabular-nums text-af-text-3">{clock(timestamp)}</span>
          )}
        </div>
        <p className="mt-1 pl-[15px] text-sm leading-[1.6] text-af-text [overflow-wrap:anywhere]">{shown}</p>
      </div>
    </div>
  );
});

export const VirtualizedTranscriptView: React.FC<VirtualizedTranscriptViewProps> = ({
  segments,
  isRecording = false,
  isPaused = false,
  isProcessing = false,
  isStopping = false,
  disableAutoScroll = false,
  hasMore = false,
  isLoadingMore = false,
  totalCount = 0,
  loadedCount = 0,
  onLoadMore,
  onSpeakerClick,
  onRenameSpeaker,
  onMergeSpeaker,
  playbackClock,
  followPlayback = false,
  onSeek,
  highlightSegmentId,
  highlightRequestKey = highlightSegmentId,
  reviewIndex,
  emptyState,
  bottomInset = 0,
  textMode = 'tidy',
  colorIndices: givenColorIndices,
}) => {
  const userName = useUserName();
  const reviewing = reviewIndex !== undefined;
  const turns = useMemo(() => reviewing
    ? segments.map(segment => ({ ...segment, memberIds: [segment.id] }))
    : mergeTurns(segments), [segments, reviewing]);
  // One colour per speaker in first-spoken order, so a renamed speaker keeps theirs.
  const colorIndices = useMemo(
    () => givenColorIndices ?? speakerColorIndexMap(turns.map((turn) => turn.speaker ?? '').filter(Boolean)),
    [givenColorIndices, turns],
  );
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const loadMoreTriggerRef = useRef<HTMLDivElement>(null);
  const useVirtualization = turns.length >= VIRTUALIZATION_THRESHOLD;
  const getItemKey = useCallback((index: number) => turns[index]?.id ?? index, [turns]);
  const recorder = isRecording || isStopping || isProcessing;
  const live = isRecording && !isStopping && !isProcessing && !disableAutoScroll;
  const following = useAutoScroll(scrollRef, contentRef, live, isPaused);

  const virtualizer = useVirtualizer({
    // Measure the short recorder list in normal flow so ten wrapped turns
    // never replace nine measured turns with a shorter estimated scroll range.
    enabled: recorder || useVirtualization,
    count: turns.length,
    getScrollElement: () => scrollRef.current,
    // The tenth turn enables the virtualizer on an already scrollable list.
    // Its default initial offset of zero would move the reader back to turn 1.
    initialOffset: () => scrollRef.current?.scrollTop ?? 0,
    estimateSize: () => 64,
    // Heights are cached per turn, not per position. When a relabel (a
    // rename, or diarization after the call) merges two turns, the turns
    // after it move up a slot; keyed by position they kept the old slot's
    // height and overlapped the bubble above.
    getItemKey,
    overscan: 10,
  });
  // Populate measurement entries even while rendering the short list in flow.
  // Its ref callbacks can then record each height before the layout switches.
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    if (!recorder) return;
    // The bottom observer owns tail corrections, including during a pause.
    // For earlier text, only compensate for rows fully above the viewport.
    virtualizer.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, list) =>
      !(live && following.current) && item.end <= (list.scrollOffset ?? 0);
    return () => { virtualizer.shouldAdjustScrollPositionOnItemSizeChange = undefined; };
  }, [recorder, live, virtualizer, following]);

  // Ignore sub-second clock ticks until they move the highlight to a new turn.
  const activeIndex = useSyncExternalStore(
    playbackClock?.subscribe ?? noPlayback,
    () => activeTurnIndex(turns, playbackClock?.getSnapshot()),
    () => -1,
  );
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
        block: reviewing ? 'nearest' : 'center', behavior: scrollBehavior(),
      });
    }
  }, [turns, useVirtualization, virtualizer, reviewing]);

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

  // Refresh can drop and restore the same target. Consume the request only
  // when its scroll runs; a different link or a cleared link permits a jump.
  const consumedRequest = useRef<string | null | undefined>(null);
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
    let disposed = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!disposed && entries[0]?.isIntersecting) onLoadMore();
      },
      { root: null, rootMargin: '100px', threshold: 0 },
    );
    observer.observe(trigger);
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [hasMore, isLoadingMore, onLoadMore, isRecording, turns.length]);

  useEffect(() => {
    if (!onLoadMore || !hasMore || isLoadingMore || isRecording) return;
    const element = scrollRef.current;
    if (!element) return;
    let frame: number | undefined;
    const onScroll = () => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        const { scrollTop, scrollHeight, clientHeight } = element;
        if (scrollHeight - scrollTop - clientHeight < 200) onLoadMore();
      });
    };
    element.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      element.removeEventListener('scroll', onScroll);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [onLoadMore, hasMore, isLoadingMore, isRecording]);

  // A new line rebuilds the turn objects. Pass only displayed values so
  // unchanged rows keep their text and controls across appends and relabels.
  const row = (turn: Turn, index: number) => (
    <TurnRow
      id={turn.id}
      speaker={turn.speaker}
      text={turn.text}
      timestamp={turn.timestamp}
      missingAudioTime={turn.missingAudioTime}
      textMode={textMode}
      colorIndex={turn.speaker ? colorIndices.get(speakerKey(turn.speaker)) : undefined}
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
        <div className="mb-2 mt-2 flex min-h-[1.25rem] items-center gap-2 px-3 text-af-text-3">
          {isPaused ? (
            <span className="text-xs text-af-warning">Paused</span>
          ) : (
            <>
              <span className="h-2 w-2 animate-af-breathe rounded-full bg-af-accent" />
              <span className="text-xs">Listening…</span>
            </>
          )}
        </div>
      )}
    </>
  );

  return (
    <div
      ref={scrollRef}
      className="h-full overflow-y-auto overscroll-contain px-3 py-3 [overflow-anchor:none]"
      style={bottomInset ? { scrollPaddingBottom: bottomInset } : undefined}
    >
      <div ref={contentRef} className="mx-auto w-full max-w-3xl" style={bottomInset ? { paddingBottom: bottomInset } : undefined}>
        {turns.length === 0 ? (
          isRecording ? (
            <div className="mt-10 flex flex-col items-center text-center">
              <span className="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-af-accent/[0.12] text-af-accent">
                <Mic className={cn('h-4 w-4', !isPaused && 'animate-af-breathe')} />
              </span>
              <p className="text-sm font-medium text-af-text">{isPaused ? 'Recording paused' : 'Listening for speech…'}</p>
              <p className="mt-1 text-xs text-af-text-3">{isPaused ? 'Resume to keep transcribing.' : 'Lines appear here as people talk.'}</p>
            </div>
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
            <div>
              {turns.map((turn, index) => (
                <div key={turn.id} data-index={recorder ? index : undefined} ref={recorder ? virtualizer.measureElement : undefined}>
                  {row(turn, index)}
                </div>
              ))}
            </div>
            {footer}
          </>
        )}
      </div>
    </div>
  );
};
