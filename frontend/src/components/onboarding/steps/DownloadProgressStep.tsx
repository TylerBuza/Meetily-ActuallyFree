import React, { useEffect, useState, useRef } from 'react';
import { Spinner } from '@/components/ui/spinner';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { Mic, Sparkles, Check, Download } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { OnboardingContainer } from '../OnboardingContainer';
import { useOnboarding } from '@/contexts/OnboardingContext';
import { OptionalModelDownloads } from '@/components/OptionalModelDownloads';
import { toast } from 'sonner';
import { Progress } from '@/components/ui/progress';
import { getSummaryModelSizeLabel, getSummaryModelSizeMb } from '@/lib/onboarding-summary-model';
import { tNow, useI18n, type MessageKey } from '@/i18n';

const PARAKEET_MODEL = 'parakeet-tdt-0.6b-v3-int8';

type DownloadStatus = 'waiting' | 'downloading' | 'completed' | 'error';

interface DownloadState {
  status: DownloadStatus;
  progress: number;
  downloadedMb: number;
  totalMb: number;
  speedMbps: number;
  error?: string | { key: MessageKey };
}

export function DownloadProgressStep() {
  const { t } = useI18n();
  const {
    goNext,
    selectedSummaryModel,
    recommendedSummaryModel,
    parakeetDownloaded,
    setParakeetDownloaded,
    summaryModelDownloaded,
    setSummaryModelDownloaded,
    startBackgroundDownloads,
  } = useOnboarding();

  const [parakeetState, setParakeetState] = useState<DownloadState>({
    status: parakeetDownloaded ? 'completed' : 'waiting',
    progress: parakeetDownloaded ? 100 : 0,
    downloadedMb: 0,
    totalMb: 670,
    speedMbps: 0,
  });

  const [summaryState, setSummaryState] = useState<DownloadState>({
    status: summaryModelDownloaded ? 'completed' : 'waiting',
    progress: summaryModelDownloaded ? 100 : 0,
    downloadedMb: 0,
    totalMb: 0,
    speedMbps: 0,
  });

  const parakeetDownloadStartedRef = useRef(false);
  const summaryDownloadStartedRef = useRef(false);
  const retryingRef = useRef(false);
  const retryingSummaryRef = useRef(false);

  // Retry download handler
  const handleRetryDownload = async () => {
    // Prevent multiple simultaneous retries
    if (retryingRef.current) {
      console.log('[DownloadProgressStep] Retry already in progress, ignoring');
      return;
    }

    console.log('[DownloadProgressStep] Retrying Parakeet download');
    retryingRef.current = true;

    // Reset error state
    setParakeetState((prev) => ({
      ...prev,
      status: 'waiting',
      error: undefined,
      progress: 0,
      downloadedMb: 0,
      speedMbps: 0,
    }));

    try {
      await invoke('parakeet_retry_download', { modelName: PARAKEET_MODEL });
      // Progress events will update state
    } catch (error) {
      console.error('[DownloadProgressStep] Retry failed:', error);
      const message = String(error);
      setParakeetState((prev) => ({
        ...prev,
        status: 'error',
        error: message,
      }));

      toast.error(tNow('onboarding.downloadRetryFailed'), {
        description: message,
      });
    } finally {
      // Allow retry again after 2 seconds
      setTimeout(() => {
        retryingRef.current = false;
      }, 2000);
    }
  };

  // Retry summary download handler
  const handleRetrySummaryDownload = async () => {
    // Prevent multiple simultaneous retries
    if (retryingSummaryRef.current) {
      console.log('[DownloadProgressStep] Summary retry already in progress, ignoring');
      return;
    }

    console.log('[DownloadProgressStep] Retrying summary model download');
    retryingSummaryRef.current = true;

    // Reset error state
    setSummaryState((prev) => ({
      ...prev,
      status: 'downloading',
      error: undefined,
      progress: 0,
      downloadedMb: 0,
      totalMb: getSummaryModelSizeMb(selectedSummaryModel || recommendedSummaryModel),
      speedMbps: 0,
    }));

    try {
      // Call download command directly (no retry command exists for built-in AI)
      const modelName = selectedSummaryModel;
      if (!modelName) {
        throw new Error('Summary model recommendation is not ready yet');
      }
      await invoke('builtin_ai_download_model', { modelName });
    } catch (error) {
      console.error('[DownloadProgressStep] Summary retry failed:', error);
      setSummaryState((prev) => ({
        ...prev,
        status: 'error',
        error: !selectedSummaryModel
          ? { key: 'onboarding.summaryRecommendationNotReady' }
          : error instanceof Error ? error.message : { key: 'onboarding.retryFailed' },
      }));

      toast.error(tNow('onboarding.summaryDownloadRetryFailed'), {
        description: tNow('onboarding.checkConnectionTryAgain'),
      });
    } finally {
      // Allow retry again after 2 seconds
      setTimeout(() => {
        retryingSummaryRef.current = false;
      }, 2000);
    }
  };

  // Start the required transcription model immediately; summary readiness must not block it.
  useEffect(() => {
    if (parakeetDownloadStartedRef.current) return;
    parakeetDownloadStartedRef.current = true;

    if (!parakeetDownloaded) {
      setParakeetState((prev) => ({ ...prev, status: 'downloading' }));
    }

    startBackgroundDownloads({
      includeParakeet: true,
      includeSummary: false,
    }).catch((error) => {
      console.error('Failed to start Parakeet download:', error);
      if (!parakeetDownloaded) {
        setParakeetState((prev) => ({ ...prev, status: 'error', error: String(error) }));
      }
    });
  }, []);

  // Step 2 starts only after the required transcription model reaches 100%.
  useEffect(() => {
    if (summaryDownloadStartedRef.current) return;
    if (!parakeetDownloaded || summaryModelDownloaded) return;
    if (!selectedSummaryModel) return;
    summaryDownloadStartedRef.current = true;

    startSummaryDownload();
  }, [parakeetDownloaded, selectedSummaryModel, summaryModelDownloaded]);

  // Listen to Parakeet download progress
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
      if (modelName === PARAKEET_MODEL) {
        setParakeetState((prev) => ({
          ...prev,
          status: status === 'completed'
            ? 'completed'
            : status === 'cancelled'
              ? 'waiting'
              : 'downloading',
          progress,
          downloadedMb: downloaded_mb ?? prev.downloadedMb,
          totalMb: total_mb ?? prev.totalMb,
          speedMbps: speed_mbps ?? prev.speedMbps,
        }));

        if (status === 'completed') {
          setParakeetDownloaded(true);
        }
      }
    });

    const unlistenComplete = listen<{ modelName: string }>(
      'parakeet-model-download-complete',
      (event) => {
        if (event.payload.modelName === PARAKEET_MODEL) {
          setParakeetState((prev) => ({ ...prev, status: 'completed', progress: 100 }));
          setParakeetDownloaded(true);
        }
      }
    );

    const unlistenError = listen<{ modelName: string; error: string }>(
      'parakeet-model-download-error',
      (event) => {
        if (event.payload.modelName === PARAKEET_MODEL) {
          setParakeetState((prev) => ({
            ...prev,
            status: 'error',
            error: event.payload.error,
          }));
        }
      }
    );

    return () => {
      unlistenProgress.then((fn) => fn());
      unlistenComplete.then((fn) => fn());
      unlistenError.then((fn) => fn());
    };
  }, []);

  // Listen to Summary Model download progress (always downloading for builtin-ai)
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
      if (selectedSummaryModel && model === selectedSummaryModel) {
        setSummaryState((prev) => ({
          ...prev,
          status: status === 'completed'
            ? 'completed'
            : status === 'error'
            ? 'error'
            : 'downloading',
          progress,
          downloadedMb: downloaded_mb ?? prev.downloadedMb,
          totalMb: (total_mb ?? prev.totalMb) || getSummaryModelSizeMb(model),
          speedMbps: speed_mbps ?? prev.speedMbps,
          error: status === 'error' ? error : undefined,
        }));

        if (status === 'completed') {
          setSummaryModelDownloaded(true);
        } else if (status === 'error') {
          setSummaryModelDownloaded(false);
        }
      }
    });

    return () => {
      unlisten.then((fn) => fn());
    };
  }, [selectedSummaryModel]);

  useEffect(() => {
    const modelForSize = selectedSummaryModel || recommendedSummaryModel;
    if (!modelForSize) return;

    setSummaryState((prev) => ({
      ...prev,
      status: summaryModelDownloaded
        ? 'completed'
        : prev.status === 'completed'
        ? 'waiting'
        : prev.status,
      progress: summaryModelDownloaded
        ? 100
        : prev.status === 'completed'
        ? 0
        : prev.progress,
      totalMb: prev.totalMb || getSummaryModelSizeMb(modelForSize),
    }));
  }, [selectedSummaryModel, recommendedSummaryModel, summaryModelDownloaded]);

  const startSummaryDownload = async () => {
    if (!summaryModelDownloaded && selectedSummaryModel) {
      try {
        setSummaryState((prev) => ({
          ...prev,
          status: 'downloading',
          totalMb: getSummaryModelSizeMb(selectedSummaryModel),
        }));
        await startBackgroundDownloads({
          includeParakeet: false,
          includeSummary: true,
          summaryModel: selectedSummaryModel,
        });
      } catch (error) {
        console.error('Failed to start summary model download:', error);
        setSummaryState((prev) => ({ ...prev, status: 'error', error: String(error) }));
      }
    }
  };

  const renderDownloadCard = (
    step: number,
    titleKey: MessageKey,
    modelName: string,
    icon: React.ReactNode,
    state: DownloadState,
    modelSize: string,
    retry: () => void,
    sizeUnit = 'MB'
  ) => (
    <div className="space-y-3 rounded-xl border border-af-border bg-af-panel p-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-af-panel-2">
            {icon}
          </div>
          <div className="min-w-0">
            <h3 className="font-medium text-af-text">{t('onboarding.downloadStepHeading', { step, title: t(titleKey) })}</h3>
            <p className="mt-1 text-xs font-medium text-af-accent [overflow-wrap:anywhere]">
              {modelName} <span className="whitespace-nowrap text-af-text-3">· {modelSize}</span>
            </p>
          </div>
        </div>
        <div className="flex min-h-8 shrink-0 items-center">
          {state.status === 'waiting' && (
            <span className="text-xs text-af-text-3">
              {t('onboarding.waiting')}
            </span>
          )}
          {state.status === 'downloading' && (
            <span className="grid h-8 w-8 place-items-center">
              <Spinner className="h-5 w-5 text-af-text-2" />
            </span>
          )}
          {state.status === 'completed' && (
            <div className="flex h-6 w-6 items-center justify-center rounded-full bg-af-success/10" role="img" aria-label={t('onboarding.downloaded')}>
              <Check className="w-4 h-4 text-af-success" />
            </div>
          )}
          {state.status === 'error' && (
            <span className="text-sm text-af-danger">{t('onboarding.statusFailed')}</span>
          )}
        </div>
      </div>

      {/* Progress Bar */}
      {state.status === 'downloading' && (
        <div className="space-y-2">
          <Progress aria-label={`${t('common.downloading')} ${t(titleKey)}`} value={state.progress} className="h-2" />
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs tabular-nums">
            <span className="text-af-text-2">
              {state.downloadedMb.toFixed(1)} {sizeUnit} / {state.totalMb.toFixed(1)} {sizeUnit}
            </span>
            <div className="flex items-center gap-2">
              {state.speedMbps > 0 && (
                <span className="text-af-text-3">
                  {state.speedMbps.toFixed(1)} {sizeUnit}/s
                </span>
              )}
              <span className="font-semibold text-af-text">
                {Math.round(state.progress)}%
              </span>
            </div>
          </div>
        </div>
      )}

      {state.status === 'error' && state.error && (
        <div className="mt-2 p-3 bg-af-danger/10 border border-af-danger/35 rounded-md">
          <p className="text-sm text-af-danger font-medium">{t('onboarding.downloadError')}</p>
          <p className="mt-1 text-xs text-af-danger [overflow-wrap:anywhere]">
            {typeof state.error === 'string' ? state.error : t(state.error.key)}
          </p>
          <Button onClick={retry} className="mt-3 w-full" aria-label={`${t('onboarding.downloadTryAgain')}: ${t(titleKey)}`}>
             {t('onboarding.downloadTryAgain')}
          </Button>
        </div>
      )}
    </div>
  );

  return (
    <OnboardingContainer
      title={t('onboarding.gettingThingsReady')}
      description={t('onboarding.gettingThingsReadyDescription')}
      step={3}
    >
      <div className="flex flex-col items-center space-y-4">
        {/* Download Cards */}
        <div className="w-full max-w-lg space-y-4">
          {renderDownloadCard(
            1,
            'onboarding.transcriptionEngine',
            PARAKEET_MODEL,
            <Mic className="w-5 h-5 text-af-text-2" />,
            parakeetState,
            '~670 MB',
            handleRetryDownload
          )}

          {renderDownloadCard(
            2,
            'onboarding.summaryEngine',
            selectedSummaryModel || recommendedSummaryModel || t('onboarding.selectingRecommendedModel'),
            <Sparkles className="w-5 h-5 text-af-text-2" />,
            summaryState,
            getSummaryModelSizeLabel(selectedSummaryModel || recommendedSummaryModel),
            handleRetrySummaryDownload,
            'MiB'
          )}
          <OptionalModelDownloads activeOnly />
        </div>

        {/* Info Message - Only show when Parakeet is downloaded */}
        {parakeetDownloaded && !summaryModelDownloaded && (
          <p role="status" className="flex w-full max-w-lg items-center gap-3 rounded-lg bg-af-success/10 p-4 text-sm text-af-success">
            <Download className="h-4 w-4 shrink-0" />
            {t('onboarding.continueWhileSummaryDownloads')}
          </p>
        )}

        {/* Continue Button */}
        <div className="w-full max-w-xs">
          <Button
            onClick={goNext}
            className="h-11 w-full"
          >
            {t('onboarding.continue')}
          </Button>
        </div>
      </div>
    </OnboardingContainer>
  );
}
