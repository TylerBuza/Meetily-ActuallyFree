'use client';

import React, { useEffect, useRef, useState, useCallback } from 'react';
import { listen } from '@tauri-apps/api/event';
import { toast } from 'sonner';
import { ArrowBigDownDash } from 'lucide-react';
import { getDownloadTotalMb } from '@/lib/onboarding-summary-model';
import { useOnboarding } from '@/contexts/OnboardingContext';
import { useOptionalModelDownloads } from '@/contexts/OptionalModelDownloadsContext';
import { Progress } from '@/components/ui/progress';
import { tNow, useI18n, type I18nContextValue, type MessageKey } from '@/i18n';

interface DownloadProgress {
  modelName: string;
  displayNameKey?: MessageKey;
  progress: number;
  downloadedMb?: number;
  totalMb?: number;
  speedMbps?: number;
  status: 'downloading' | 'activating' | 'completed' | 'error' | 'cancelled';
  verifying?: boolean;
  unitLabel?: string;
  error?: string;
}

// Categorize error messages for better user experience
function categorizeError(error: string, t: I18nContextValue['t']): string {
  const lowerError = error.toLowerCase();

  if (lowerError.includes('network') ||
    lowerError.includes('connection') ||
    lowerError.includes('timeout') ||
    lowerError.includes('failed to start download')) {
    return t('shell.networkError');
  }

  if (lowerError.includes('status:') || lowerError.includes('http')) {
    return t('shell.serverError');
  }

  if (lowerError.includes('disk') ||
    lowerError.includes('write') ||
    lowerError.includes('file')) {
    return t('shell.storageError');
  }

  if (lowerError.includes('invalid') || lowerError.includes('validation')) {
    return t('shell.validationError');
  }

  // Fallback to original error
  return error;
}

function DownloadProgressRow({ download }: { download: DownloadProgress }) {
  const { t } = useI18n();
  const unitLabel = download.unitLabel ?? 'MB';
  // Redraw even a stalled transfer in the new language. Listener ownership,
  // toast IDs and progress are independent of the text shown here.
  const displayName = download.displayNameKey
    ? t(download.displayNameKey, { model: download.modelName }) : download.modelName;
  const detail = download.status === 'activating' ? t('shell.enablingModel')
    : download.verifying ? t('feedback.verifyingDownload') : t('common.downloading');

  return (
    <div className="flex w-full min-w-0 items-center gap-3 p-3">
      <div className="grid size-8 shrink-0 place-items-center rounded-full bg-af-panel-2">
        <ArrowBigDownDash className="size-5 text-af-text-2" />
      </div>
      <div className="min-w-0 flex-1">
        <p className="mb-1.5 text-[13px] font-semibold text-af-text [overflow-wrap:anywhere]">
          {displayName}
        </p>
        <Progress
          aria-label={displayName}
          value={download.progress}
          aria-valuetext={`${detail} ${Math.round(download.progress)}%`}
          className="mb-1.5"
        />
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-xs tabular-nums text-af-text-3">
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {download.status === 'downloading' && download.downloadedMb !== undefined && !!download.totalMb
              ? `${download.downloadedMb.toFixed(1)} / ${download.totalMb.toFixed(1)} ${unitLabel}`
              : detail}
          </span>
          <span className="flex items-center gap-1.5">
            {download.speedMbps !== undefined && download.speedMbps > 0 && (
              <span>{download.speedMbps.toFixed(1)} {unitLabel}/s</span>
            )}
            <span className="font-medium text-af-text">{Math.round(download.progress)}%</span>
          </span>
        </div>
      </div>
    </div>
  );
}

// Hook to manage download progress toasts
export function useDownloadProgressToast() {
  const [downloads, setDownloads] = useState<Map<string, DownloadProgress>>(new Map());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  useEffect(() => {
    const scheduled = timers.current;
    return () => {
      scheduled.forEach(timer => clearTimeout(timer));
      scheduled.clear();
    };
  }, []);

  const updateDownload = useCallback((modelName: string, data: DownloadProgress) => {
    setDownloads((prev) => {
      const updated = new Map(prev);
      updated.set(modelName, data);
      return updated;
    });
  }, []);

  const cleanupDownload = useCallback((modelName: string, expectedStatus: DownloadProgress['status'], delay: number = 4000) => {
    // A retry can begin before an old terminal toast expires. Delete only the
    // terminal state that scheduled this timer, never a newer active transfer.
    clearTimeout(timers.current.get(modelName));
    const timer = setTimeout(() => {
      timers.current.delete(modelName);
      setDownloads((prev) => {
        if (prev.get(modelName)?.status !== expectedStatus) return prev;
        const updated = new Map(prev);
        updated.delete(modelName);
        return updated;
      });
    }, delay);
    timers.current.set(modelName, timer);
  }, []);

  // A progress update from a second model must not reopen a dismissed result.
  // Retain the previous snapshot only; a retry can then emit the same result.
  const previous = useRef(new Map<string, DownloadProgress>());
  useEffect(() => {
    downloads.forEach(({ modelName, status, displayNameKey, error }) => {
      if (previous.current.get(modelName)?.status === status) return;
      const id = `download-${modelName}`;
      const displayName = displayNameKey ? tNow(displayNameKey, { model: modelName }) : modelName;
      if (status === 'completed') {
        toast.success(tNow('shell.downloadComplete'), { id, description: displayName, duration: 3000 });
      } else if (status === 'cancelled') {
        toast.info(tNow('shell.downloadCancelled'), { id, description: displayName, duration: 5000 });
      } else if (status === 'error') {
        toast.error(`${tNow('shell.downloadFailed')}: ${displayName}`, {
          id, description: error ? categorizeError(error, tNow) : undefined, duration: 10000,
        });
      }
    });
    previous.current = downloads;
  }, [downloads]);

  // Listen to Parakeet download events
  useEffect(() => {
    const unlistenProgress = listen<{
      modelName: string;
      progress: number;
      downloaded_mb?: number;
      total_mb?: number;
      speed_mbps?: number;
      status?: string;
    }>('parakeet-model-download-progress', (event) => {
      const { modelName, progress, downloaded_mb, total_mb, speed_mbps, status } = event.payload;

      const downloadData: DownloadProgress = {
        modelName,
        displayNameKey: 'shell.transcriptionModel',
        progress,
        downloadedMb: downloaded_mb,
        totalMb: total_mb,
        speedMbps: speed_mbps ?? 0,
        status: status === 'cancelled'
          ? 'cancelled'
          : status === 'completed'
          ? 'completed'
          : 'downloading',
      };

      updateDownload(modelName, downloadData);

      // Clean up cancelled downloads after delay to auto-dismiss toast
      if (downloadData.status === 'cancelled') {
        cleanupDownload(modelName, 'cancelled', 6000); // 5s toast + 1s buffer
      } else if (downloadData.status === 'completed') {
        cleanupDownload(modelName, 'completed');
      }
    });

    const unlistenComplete = listen<{ modelName: string }>(
      'parakeet-model-download-complete',
      (event) => {
        const { modelName } = event.payload;
        const downloadData: DownloadProgress = {
          modelName,
          displayNameKey: 'shell.transcriptionModel',
          progress: 100,
          status: 'completed',
        };
        updateDownload(modelName, downloadData);
        // Clean up after 4 seconds (completion toast duration is 3s + 1s buffer)
        cleanupDownload(modelName, 'completed', 4000);
      }
    );

    const unlistenError = listen<{ modelName: string; error: string }>(
      'parakeet-model-download-error',
      (event) => {
        const { modelName, error } = event.payload;
        const downloadData: DownloadProgress = {
          modelName,
          displayNameKey: 'shell.transcriptionModel',
          progress: 0,
          status: 'error',
          error,
        };
        updateDownload(modelName, downloadData);
        // Clean up after 11 seconds (error toast duration is 10s + 1s buffer)
        cleanupDownload(modelName, 'error', 11000);
      }
    );

    return () => {
      unlistenProgress.then((fn) => fn());
      unlistenComplete.then((fn) => fn());
      unlistenError.then((fn) => fn());
    };
  }, [updateDownload, cleanupDownload]);

  // Listen to Built-in AI summary model download events
  useEffect(() => {
    const unlisten = listen<{
      model: string;
      progress: number;
      downloaded_mb?: number;
      total_mb?: number;
      speed_mbps?: number;
      status: string;
      error?: string;
    }>('builtin-ai-download-progress', (event) => {
      const { model, progress, downloaded_mb, total_mb, speed_mbps, status, error } = event.payload;

      const downloadData: DownloadProgress = {
        modelName: model,
        displayNameKey: 'shell.summaryModel',
        progress: progress ?? 0,
        downloadedMb: downloaded_mb ?? 0,
        totalMb: getDownloadTotalMb(total_mb, model),
        speedMbps: speed_mbps ?? 0,
        unitLabel: 'MiB',
        status: status === 'completed'
          ? 'completed'
          : status === 'cancelled'
            ? 'cancelled'
            : status === 'error'
              ? 'error'
              : 'downloading',
        error: status === 'error' ? error : undefined,
      };

      updateDownload(model, downloadData);

      // Clean up finished downloads after delay to prevent endless toasts
      if (downloadData.status === 'completed') {
        cleanupDownload(model, 'completed', 4000);  // 3s toast + 1s buffer
      } else if (downloadData.status === 'error') {
        cleanupDownload(model, 'error', 11000); // 10s toast + 1s buffer
      } else if (downloadData.status === 'cancelled') {
        cleanupDownload(model, 'cancelled', 6000);  // 5s toast + 1s buffer
      }
    });

    return () => {
      unlisten.then((fn) => fn());
    };
  }, [updateDownload, cleanupDownload]);

  return { downloads };
}

// Keep the target fixed when several transfers report progress together.
// Only the details expand; the title strip and the page stay in place.
function BackgroundDownloads({ downloads }: { downloads: DownloadProgress[] }) {
  const { t } = useI18n();
  const [state, setState] = useState<'closed' | 'preview' | 'open'>('closed');
  const open = state !== 'closed';
  const first = downloads[0];
  return (
    <div
      className="af-downloads fixed right-3 top-0 z-40 flex h-8 items-center"
      onMouseEnter={() => setState(current => current === 'closed' ? 'preview' : current)}
      onMouseLeave={(event) => {
        if (!event.currentTarget.contains(document.activeElement)) setState('closed');
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setState('closed');
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || !open) return;
        event.stopPropagation();
        event.currentTarget.querySelector('button')?.focus();
        setState('closed');
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls="background-downloads"
        onClick={() => setState(current => current === 'open' ? 'closed' : 'open')}
        className="inline-flex h-6 items-center gap-1.5 rounded-md bg-af-accent/10 px-2 text-xs font-medium tabular-nums text-af-accent hover:bg-af-accent/20 focus-visible:outline-offset-0"
      >
        <ArrowBigDownDash size={15} />
        {downloads.length === 1 ? (
          <>
            {t(first.status === 'activating' ? 'shell.enablingModelLabel' : 'shell.downloadingModelLabel')}
            <span className="min-w-9 text-right">{Math.round(first.progress)}%</span>
          </>
        ) : t('shell.downloadCount', { count: downloads.length })}
      </button>
      <div
        id="background-downloads"
        role="region"
        aria-label={t('shell.backgroundDownloads')}
        hidden={!open}
        className="af-appear absolute right-0 top-full max-h-[calc(100vh-3rem)] w-[22rem] divide-y divide-af-border overflow-y-auto overscroll-contain rounded-xl border border-af-border-strong bg-af-elevated shadow-lg"
      >
        {downloads.map(download => <DownloadProgressRow key={download.modelName} download={download} />)}
      </div>
    </div>
  );
}

export function DownloadProgressToastProvider() {
  const { downloads } = useDownloadProgressToast();
  const { jobs } = useOptionalModelDownloads();
  const { currentStep } = useOnboarding();
  // Reuse the app-level jobs instead of another set of native listeners. This
  // restores existing progress when the panel mounts and survives route changes;
  // optional activation and terminal notifications stay owned by the context.
  const optionalDownloads: DownloadProgress[] = (['whisper', 'nemotron'] as const).flatMap((model) => {
    const job = jobs[model];
    if (job.status !== 'downloading' && job.status !== 'activating') return [];
    return [{
      modelName: `optional-${model}`,
      displayNameKey: model === 'whisper' ? 'shell.whisperDescription' : 'shell.nemotronDescription',
      progress: job.progress,
      status: job.status,
      verifying: job.verifying,
    }];
  });
  const activeDownloads = [
    ...Array.from(downloads.values()).filter((download) => download.status === 'downloading'),
    ...optionalDownloads,
  ];

  // The download step owns its progress UI. Show this background status only
  // after the user continues to the rest of onboarding.
  if (currentStep <= 3 || activeDownloads.length === 0) return null;

  return <BackgroundDownloads downloads={activeDownloads} />;
}
