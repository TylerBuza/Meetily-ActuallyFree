import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ChevronDown, ChevronUp, ChevronsDown, ChevronsUp, Play } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { VirtualizedTranscriptView, type VirtualizedTranscriptViewProps } from '@/components/VirtualizedTranscriptView';
import { convertTranscriptsToSegments } from '@/hooks/usePaginatedTranscripts';
import type { MeetingMetadata, PaginatedTranscriptsResponse } from '@/types';
import { savedSpeakerLabels, speakerKey, splitSpeakerLabel } from '@/utils/speakerUtils';

const PAGE_SIZE = 100;

export function reviewSpeakerAfterEdit(
  review: { speaker: string; previousLabel?: string },
  edit: { from: string; to: string; scope?: 'all' | 'line' },
) {
  if (edit.scope === 'line' || speakerKey(edit.from) !== speakerKey(review.speaker)) return review;
  return { speaker: edit.to, previousLabel: edit.from };
}

type Props = Pick<VirtualizedTranscriptViewProps, 'textMode' | 'colorIndices' | 'onSpeakerClick'> & {
  meeting: MeetingMetadata;
  speaker: string;
  previousLabel?: string;
  onShowRemaining: (label: string) => void;
  onPlay?: (seconds: number) => void;
  onIdentify: (label: string) => void;
  onClear: () => void;
};

export function SpeakerLineReview({
  meeting, speaker, previousLabel, onShowRemaining, onPlay, onIdentify, onClear, ...view
}: Props) {
  const variants = useMemo(() => savedSpeakerLabels(meeting.speaker_label_counts, speaker), [meeting.speaker_label_counts, speaker]);
  const remaining = useMemo(() => previousLabel && speakerKey(previousLabel) !== speakerKey(speaker)
    ? savedSpeakerLabels(meeting.speaker_label_counts, previousLabel) : [], [meeting.speaker_label_counts, previousLabel, speaker]);
  const label = variants.map(part => part.label).join(' / ') || speaker;
  const [position, setPosition] = useState(0);
  const [retry, setRetry] = useState(0);
  const controls = useRef<HTMLDivElement>(null);
  const selectedId = useRef<string>();
  const offset = Math.floor(position / PAGE_SIZE) * PAGE_SIZE;
  // A new metadata snapshot after editing invalidates the page even when the
  // counts stayed the same (e.g. a different voice on an overlapping line).
  const request = useMemo(() => ({
    meetingId: meeting.id,
    speakerLabels: meeting.speaker_label_counts
      .filter(({ label }) => splitSpeakerLabel(label).some(part => speakerKey(part) === speakerKey(speaker)))
      .map(({ label }) => label),
    offset, limit: PAGE_SIZE,
  }), [meeting.id, meeting.speaker_label_counts, speaker, offset]);
  const [result, setResult] = useState<{ request: typeof request; page?: PaginatedTranscriptsResponse }>();
  const page = result?.request === request ? result.page : undefined;
  const failed = result?.request === request && !page;

  useEffect(() => {
    controls.current?.focus();
  }, [speaker]);

  useEffect(() => {
    let cancelled = false;
    invoke<PaginatedTranscriptsResponse>('api_get_meeting_transcripts', request).then(data => {
      if (cancelled) return;
      // A single-line correction can remove the last row on the last page.
      const retained = data.transcripts.findIndex(row => row.id === selectedId.current);
      if (data.total_count) setPosition(current => retained >= 0
        ? request.offset + retained
        : Math.min(current, data.total_count - 1));
      setResult({ request, page: data });
    }).catch(() => {
      if (!cancelled) setResult({ request });
    });
    return () => { cancelled = true; };
  }, [request, retry]);

  const segments = useMemo(() => convertTranscriptsToSegments(page?.transcripts ?? []), [page]);
  const index = position - offset;
  const current = segments[index];
  useEffect(() => {
    if (current) selectedId.current = current.id;
  }, [current]);
  const total = page?.total_count ?? 0;
  const canPlay = onPlay && current && !current.missingAudioTime;
  const move = (next: number) => {
    if (next >= 0 && next < total) setPosition(next);
  };

  return (
    <div className="flex h-full min-h-0 flex-col" onKeyDown={event => {
      if (event.key === 'Escape') onClear();
    }}>
      <div
        ref={controls}
        role="group"
        aria-label={`Review lines by ${label}`}
        tabIndex={-1}
        className="flex flex-wrap items-center gap-1 border-b border-af-border bg-af-panel-2 px-3 py-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-af-accent/60"
        onKeyDown={event => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          move(position + (event.key === 'ArrowUp' ? -1 : 1));
        }}
      >
        <span className="min-w-0 flex-auto truncate text-sm font-semibold" title={label}>{label}</span>
        <span className="mr-1 text-xs tabular-nums text-af-text-3" role="status">
          {failed ? 'Could not load lines' : !page ? 'Loading…' : total ? `${position + 1} of ${total}` : 'No lines'}
        </span>
        <div className="flex items-center gap-0.5">
          {total > PAGE_SIZE && (
            <Button size="icon-xs" variant="ghost" aria-label="Previous page" title="Previous page" disabled={!offset} onClick={() => move(offset - PAGE_SIZE)}>
              <ChevronsUp />
            </Button>
          )}
          <Button size="icon-xs" variant="ghost" className="aria-disabled:opacity-45" aria-label="Previous line" title="Previous line (↑)" aria-disabled={!total || !position} onClick={() => move(position - 1)}>
            <ChevronUp />
          </Button>
          <Button size="xs" variant="soft" disabled={!canPlay} onClick={() => canPlay && onPlay(current.timestamp)}>
            <Play /> Play
          </Button>
          <Button size="icon-xs" variant="ghost" className="aria-disabled:opacity-45" aria-label="Next line" title="Next line (↓)" aria-disabled={position + 1 >= total} onClick={() => move(position + 1)}>
            <ChevronDown />
          </Button>
          {total > PAGE_SIZE && (
            <Button size="icon-xs" variant="ghost" aria-label="Next page" title="Next page" disabled={!page?.has_more} onClick={() => move(offset + PAGE_SIZE)}>
              <ChevronsDown />
            </Button>
          )}
        </div>
        <Button size="xs" variant="secondary" disabled={!current} onClick={() => onIdentify(variants[0].label)}>Identify</Button>
        <Button size="xs" variant="ghost" onClick={onClear}>Show all</Button>
        {remaining.length > 0 && (
          <Button size="xs" variant="link" className="max-w-full" onClick={() => onShowRemaining(remaining[0].label)}>
            <span className="truncate">Review unchanged labels: {remaining.map(part => part.label).join(' / ')}</span>
          </Button>
        )}
      </div>
      <div className="min-h-0 flex-1">
        {failed ? (
          <Button className="m-4" variant="secondary" onClick={() => {
            setResult(undefined);
            setRetry(n => n + 1);
          }}>Retry</Button>
        ) : page && (
          <VirtualizedTranscriptView
            {...view}
            disableAutoScroll
            segments={segments}
            reviewIndex={index}
            emptyState={<p className="p-4 text-sm text-af-text-3">No lines remain for this speaker.</p>}
            onSeek={onPlay && ((seconds, id) => {
              move(offset + segments.findIndex(segment => segment.id === id));
              onPlay(seconds);
            })}
          />
        )}
      </div>
    </div>
  );
}
