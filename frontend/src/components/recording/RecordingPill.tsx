'use client';

/**
 * The main pane reserves a row for these controls away from the recorder.
 */
import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { ArrowUpRight, Pause, Play, Square } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { useRecordingState } from '@/contexts/RecordingStateContext';
import { Hint } from '@/components/ui/tooltip';
import { formatClock } from '@/lib/dates';
import { requestRecordingStop } from '@/lib/recording-launch';
import { tNow, useI18n } from '@/i18n';

/** Elapsed recording time, excluding pauses (matches the floating bar). */
export function useRecordingClock(): number {
  const { activeDuration, recordingDuration } = useRecordingState();
  return Math.floor(activeDuration ?? recordingDuration ?? 0);
}

export function RecordingPill() {
  const { t } = useI18n();
  const pathname = usePathname();
  const router = useRouter();
  const { isRecording, isPaused, isStopping } = useRecordingState();
  const elapsed = useRecordingClock();
  const [busy, setBusy] = useState(false);

  if (!isRecording || pathname === '/' || (pathname ?? '').startsWith('/minibar')) return null;

  const togglePause = async () => {
    setBusy(true);
    try {
      await invoke(isPaused ? 'resume_recording' : 'pause_recording');
    } catch (error) {
      toast.error(tNow(isPaused ? 'recording.couldNotResume' : 'recording.couldNotPause'), {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
    }
  };

  // The recorder owns the stop and save flow; it picks this up on arrival.
  const stop = () => requestRecordingStop((href) => router.push(href));

  return (
    <div className="af-recording-row flex shrink-0 justify-center border-b border-af-border bg-af-panel-2 py-1.5">
      <div className="flex items-center gap-1" role="group" aria-label="Recording controls">
        <button
          type="button"
          onClick={() => router.push('/')}
          className="group flex h-8 items-center gap-2 rounded-full pl-2 pr-2.5 text-sm transition-colors hover:bg-af-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent/60"
          aria-label={t('recording.backToLiveRecording')}
        >
          <span className={cn('h-2.5 w-2.5 rounded-full', isPaused ? 'bg-af-warning' : 'bg-af-record')} />
          <span className={cn('font-semibold', isPaused ? 'text-af-warning' : 'text-af-record')}>{t(isStopping ? 'recording.statusStopping' : isPaused ? 'recording.statusPaused' : 'recording.statusRecording')}</span>
          <span className="tabular-nums text-af-text-2">{formatClock(elapsed)}</span>
          <ArrowUpRight className="h-3.5 w-3.5 text-af-text-3 transition-transform duration-150 group-hover:-translate-y-px group-hover:translate-x-px group-hover:text-af-text" />
        </button>
        <span className="mx-0.5 h-5 w-px bg-af-border" />
        <Hint label={t(isPaused ? 'recording.resume' : 'recording.pause')} side="bottom">
          <button
            type="button"
            onClick={togglePause}
            disabled={busy || isStopping}
            aria-label={t(isPaused ? 'recording.resumeRecording' : 'recording.pauseRecording')}
            className="flex h-8 w-8 items-center justify-center rounded-full text-af-text-2 transition-colors hover:bg-af-hover hover:text-af-text disabled:opacity-40"
          >
            {isPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          </button>
        </Hint>
        <Hint label={t('recording.stopAndSave')} side="bottom">
          <button
            type="button"
            onClick={stop}
            disabled={isStopping}
            aria-label={t('recording.stopRecording')}
            className="af-record-button flex h-8 w-8 items-center justify-center rounded-full disabled:opacity-40"
          >
            <Square className="h-3 w-3" fill="currentColor" />
          </button>
        </Hint>
      </div>
    </div>
  );
}
