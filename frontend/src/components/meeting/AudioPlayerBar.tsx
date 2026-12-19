'use client';

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Pause, Play, RotateCcw, RotateCw, ScrollText, VolumeX } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Hint } from '@/components/ui/tooltip';
import { Spinner } from '@/components/ui/spinner';
import { PLAYBACK_RATES, type MeetingAudioControls } from '@/hooks/useMeetingAudio';
import { waveformBars } from '@/hooks/useWaveform';

export function formatPlayback(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function isTyping(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  if (!element) return false;
  return !!element.closest('button, [role="button"], input, textarea, select, [contenteditable="true"], [role="textbox"], [role="dialog"], [role="menu"]');
}

export type TranscriptTextMode = 'clean' | 'verbatim';

const WAVE_HEIGHT = 28;
/** Bar pitch in px: a 2px bar and a 1px gap. */
const WAVE_PITCH = 3;

/**
 * The recording's loudness as bars (Labs waveform scrubbing). Drawn twice,
 * dim and in the accent colour, and the accent copy is cut at the playhead,
 * so playback only moves one clip edge instead of redrawing every bar.
 */
function Waveform({ peaks, progress }: { peaks: number[]; progress: number }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const observer = new ResizeObserver(([entry]) => setWidth(Math.round(entry.contentRect.width)));
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  const path = useMemo(() => {
    const bars = waveformBars(peaks, Math.floor(width / WAVE_PITCH));
    if (bars.length === 0) return '';
    const step = width / bars.length;
    const barWidth = Math.max(1, Math.min(step - 1, 2));
    return bars
      .map((value, index) => {
        const height = Math.max(2, value * WAVE_HEIGHT);
        const x = index * step + (step - barWidth) / 2;
        const y = (WAVE_HEIGHT - height) / 2;
        return `M${x.toFixed(1)} ${y.toFixed(1)}h${barWidth.toFixed(1)}v${height.toFixed(1)}h-${barWidth.toFixed(1)}z`;
      })
      .join('');
  }, [peaks, width]);

  const svg = (className: string) => (
    <svg width={width} height={WAVE_HEIGHT} viewBox={`0 0 ${width} ${WAVE_HEIGHT}`} className={cn('block shrink-0', className)} aria-hidden>
      <path d={path} />
    </svg>
  );

  return (
    <div ref={boxRef} className="relative h-7 w-full">
      {width > 0 && (
        <>
          {svg('fill-af-text/[0.22] transition-colors group-hover:fill-af-text/[0.3]')}
          <div className="absolute inset-y-0 left-0 overflow-hidden" style={{ width: `${progress}%` }}>
            {svg('fill-af-accent')}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Transport for a meeting's recording, docked under the transcript. Space
 * toggles playback when focus is not in a text field.
 *
 * Labs adds a waveform in place of the plain track (`waveform`), slower
 * speeds (`rates`), and the Clean/Verbatim transcript switch (`textMode`).
 */
export function AudioPlayerBar({
  audio,
  follow,
  onFollowChange,
  waveform,
  rates = PLAYBACK_RATES,
  textMode,
  onTextModeChange,
}: {
  audio: MeetingAudioControls;
  follow: boolean;
  onFollowChange?: (follow: boolean) => void;
  waveform?: number[] | null;
  rates?: number[];
  textMode?: TranscriptTextMode;
  onTextModeChange?: (mode: TranscriptTextMode) => void;
}) {
  const { status, playing, rate, toggle } = audio;

  useEffect(() => {
    if (status !== 'ready') return;
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.defaultPrevented || event.repeat || isTyping(event.target)) return;
      event.preventDefault();
      toggle();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [status, toggle]);

  const textSwitch =
    textMode && onTextModeChange ? (
      <Hint label={textMode === 'clean' ? 'Show every word as spoken' : 'Hide hesitations and repeats'}>
        <button
          type="button"
          onClick={() => onTextModeChange(textMode === 'clean' ? 'verbatim' : 'clean')}
          aria-pressed={textMode === 'clean'}
          className={cn(
            'h-7 shrink-0 rounded-md px-2 text-[11px] font-semibold transition-colors',
            textMode === 'clean'
              ? 'bg-af-accent/[0.12] text-af-accent hover:bg-af-accent/[0.18]'
              : 'text-af-text-2 hover:bg-af-hover hover:text-af-text',
          )}
        >
          {textMode === 'clean' ? 'Clean' : 'Verbatim'}
        </button>
      </Hint>
    ) : null;

  if (status === 'unavailable' || status === 'error') {
    return (
      <div className="flex h-14 items-center gap-2 border-t border-af-border px-4 text-xs text-af-text-3">
        <VolumeX className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate">
          {status === 'error' ? 'The recording could not be played.' : 'No audio was saved for this meeting.'}
        </span>
        {textSwitch}
      </div>
    );
  }

  const nextRate = rates[(rates.indexOf(rate) + 1) % rates.length];
  const button =
    'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-af-text-2 transition-colors hover:bg-af-hover hover:text-af-text disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent/60';

  return (
    // h-14 matches the sidebar footer, so their top borders line up.
    <div className="af-playback flex h-14 shrink-0 items-center gap-1 border-t border-af-border bg-af-panel-2/60 px-3">
      <Hint label="Back 10 seconds">
        <button type="button" className={button} onClick={() => audio.skip(-10)} disabled={status !== 'ready'} aria-label="Back 10 seconds">
          <RotateCcw className="h-4 w-4" />
        </button>
      </Hint>
      <Hint label={playing ? 'Pause' : 'Play'} shortcut="Space">
        <button
          type="button"
          onClick={audio.toggle}
          disabled={status !== 'ready'}
          aria-label={playing ? 'Pause' : 'Play'}
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-af-accent text-af-on-accent shadow-sm transition-[background-color,transform] hover:bg-af-accent-hover motion-safe:active:scale-95 disabled:opacity-50"
        >
          {status === 'loading' ? <Spinner size={14} /> : playing ? <Pause className="h-4 w-4" fill="currentColor" /> : <Play className="ml-0.5 h-4 w-4" fill="currentColor" />}
        </button>
      </Hint>
      <Hint label="Forward 10 seconds">
        <button type="button" className={button} onClick={() => audio.skip(10)} disabled={status !== 'ready'} aria-label="Forward 10 seconds">
          <RotateCw className="h-4 w-4" />
        </button>
      </Hint>

      <PlaybackPosition audio={audio} waveform={waveform} />

      <Hint label="Playback speed">
        <button
          type="button"
          onClick={() => audio.setRate(nextRate)}
          aria-label={`Playback speed: ${rate}×`}
          disabled={status !== 'ready'}
          className="h-7 min-w-[2.75rem] shrink-0 rounded-md px-1.5 text-[11px] font-semibold tabular-nums text-af-text-2 transition-colors hover:bg-af-hover hover:text-af-text disabled:opacity-40"
        >
          {rate}×
        </button>
      </Hint>
      {textSwitch}
      {onFollowChange && <Hint label={follow ? 'Stop following the playback' : 'Follow the playback'}>
        <button
          type="button"
          onClick={() => onFollowChange(!follow)}
          aria-pressed={follow}
          className={cn(button, follow && 'bg-af-accent/[0.12] text-af-accent hover:bg-af-accent/[0.18] hover:text-af-accent')}
          aria-label="Follow the playback"
        >
          <ScrollText className="h-4 w-4" />
        </button>
      </Hint>}
    </div>
  );
}

function PlaybackPosition({ audio, waveform }: { audio: MeetingAudioControls; waveform?: number[] | null }) {
  const { status, duration, clock } = audio;
  const currentTime = useSyncExternalStore(clock.subscribe, clock.getSnapshot, () => null);
  const [scrubbing, setScrubbing] = useState<number | null>(null);
  const shown = scrubbing ?? currentTime ?? 0;
  const progress = duration > 0 ? Math.min(100, (shown / duration) * 100) : 0;
  const showWave = !!waveform && waveform.length > 0 && status === 'ready';
  const positionAt = (event: React.PointerEvent<HTMLDivElement>) => {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    return width ? Math.max(0, Math.min(1, (event.clientX - left) / width)) * duration : 0;
  };

  return (
    <>
      <span className="af-playback-time ml-1.5 min-w-10 shrink-0 text-right text-xs tabular-nums text-af-text-2">{formatPlayback(shown)}</span>
      <div
        role="slider"
        aria-label="Playback position"
        aria-valuemin={0}
        aria-valuemax={Math.round(duration)}
        aria-valuenow={Math.round(shown)}
        aria-valuetext={`${formatPlayback(shown)} of ${formatPlayback(duration)}`}
        tabIndex={status === 'ready' ? 0 : -1}
        onPointerDown={(event) => {
          if (status !== 'ready' || event.button !== 0 || !event.isPrimary) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          setScrubbing(positionAt(event));
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) setScrubbing(positionAt(event));
        }}
        onPointerUp={(event) => {
          if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
          audio.seek(positionAt(event));
          setScrubbing(null);
        }}
        onLostPointerCapture={() => setScrubbing(null)}
        onKeyDown={(event) => {
          if (event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            audio.seek(event.key === 'Home' ? 0 : duration);
          }
          if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault();
            audio.skip(event.key === 'ArrowLeft' ? -5 : 5);
          }
        }}
        className="af-playback-track group relative mx-2 flex h-8 min-w-0 flex-1 cursor-pointer touch-none items-center rounded-sm focus-visible:outline-offset-0"
      >
        {showWave ? (
          <>
            <Waveform peaks={waveform!} progress={progress} />
            <div
              className="pointer-events-none absolute inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-af-text/80 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
              style={{ left: `${progress}%`, opacity: scrubbing !== null ? 1 : undefined }}
            />
          </>
        ) : (
          <>
            <div className="relative h-[5px] w-full overflow-hidden rounded-full bg-af-text/20">
              <div className="h-full origin-left rounded-full bg-af-accent" style={{ transform: `scaleX(${progress / 100})` }} />
            </div>
            <div
              className="pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-af-accent shadow-sm transition-transform motion-safe:group-hover:scale-110"
              style={{ left: `${progress}%`, opacity: scrubbing !== null ? 1 : undefined }}
            />
          </>
        )}
      </div>
      <span className="af-playback-time min-w-10 shrink-0 text-xs tabular-nums text-af-text-3">{formatPlayback(duration)}</span>
    </>
  );
}
