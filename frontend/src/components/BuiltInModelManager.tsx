'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { toast } from 'sonner';
import { ModelCard } from '@/components/shared/ModelCard';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/surface';
import type { BuiltInModelInfo } from '@/lib/builtin-ai';
import { formatSummaryModelSizeLabelFromMb } from '@/lib/onboarding-summary-model';
import { cn } from '@/lib/utils';
import { tNow, useI18n } from '@/i18n';

interface Transfer {
  model: string;
  status: 'downloading' | 'completed' | 'cancelled' | 'error';
  progress: number;
  downloaded_mb?: number;
  total_mb?: number;
  speed_mbps?: number;
  error?: string;
}

interface BuiltInModelManagerProps {
  selectedModel: string;
  onModelSelect: (model: string) => void;
  layout?: 'inline' | 'dialog';
}

function transferDetail(transfer?: Transfer) {
  if (!transfer?.total_mb || transfer.downloaded_mb == null) return;
  const speed = transfer.speed_mbps ? ` · ${transfer.speed_mbps.toFixed(1)} MiB/s` : '';
  return `${transfer.downloaded_mb.toFixed(1)} / ${transfer.total_mb.toFixed(1)} MiB${speed}`;
}

export function BuiltInModelManager({ selectedModel, onModelSelect, layout = 'inline' }: BuiltInModelManagerProps) {
  const { t } = useI18n();
  const [models, setModels] = useState<BuiltInModelInfo[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [transfers, setTransfers] = useState<Record<string, Transfer>>({});
  const selection = useRef({ selectedModel, onModelSelect });
  const request = useRef(0);
  useEffect(() => {
    selection.current = { selectedModel, onModelSelect };
  }, [selectedModel, onModelSelect]);

  // Keep the list mounted across a refresh. The user may have selected a
  // different model while another file finished downloading in the background.
  const fetchModels = useCallback(async () => {
    const id = ++request.current;
    setLoadFailed(false);
    try {
      const data = await invoke<BuiltInModelInfo[]>('builtin_ai_list_models');
      if (id !== request.current) return;
      setModels(data);
      if (!selection.current.selectedModel) {
        const first = data.find(model => model.status.type === 'available');
        if (first) selection.current.onModelSelect(first.name);
      }
    } catch (error) {
      if (id !== request.current) return;
      console.error('Failed to fetch built-in AI models:', error);
      setLoadFailed(true);
    }
  }, []);

  const clearTransfer = useCallback((name: string) => {
    setTransfers(previous => {
      if (!previous[name]) return previous;
      const next = { ...previous };
      delete next[name];
      return next;
    });
  }, []);

  useEffect(() => {
    let disposed = false;
    const listener = listen<Transfer>('builtin-ai-download-progress', ({ payload }) => {
      if (disposed) return;
      const { model, status } = payload;
      if (status === 'downloading') {
        setTransfers(previous => ({ ...previous, [model]: payload }));
        return;
      }
      // 100% can still be verifying. Native completion owns the refresh, and
      // DownloadProgressToastProvider owns the one terminal notification.
      clearTransfer(model);
      const next: BuiltInModelInfo['status'] = status === 'completed' ? { type: 'available' }
        : status === 'cancelled' ? { type: 'not_downloaded' }
        : { type: 'error', Error: payload.error ?? 'Download failed' };
      setModels(previous => previous?.map(item =>
        item.name === model ? { ...item, status: next } : item,
      ) ?? null);
      // Refresh any partial-file metadata. A failure is transient and isn't
      // persisted, so preserve its Retry action until another attempt.
      if (status !== 'error') void fetchModels();
    });
    void fetchModels();
    return () => {
      disposed = true;
      request.current++;
      void listener.then(unlisten => unlisten());
    };
  }, [clearTransfer, fetchModels]);

  const downloadModel = async (modelName: string) => {
    setTransfers(previous => ({
      ...previous,
      [modelName]: { model: modelName, status: 'downloading', progress: 0 },
    }));
    try {
      await invoke('builtin_ai_download_model', { modelName });
    } catch (error) {
      // A cancellation also rejects the original command. Its event already
      // retired the transfer; a new attempt may now be running.
      if (String(error).startsWith('CANCELLED:')) return;
      clearTransfer(modelName);
      // Initialization can fail before native progress events begin. Share the
      // ID with the app-wide notice if the command also reported an error.
      toast.error(tNow('modelManagers.failedToDownload', { model: modelName }), { id: `download-${modelName}` });
    }
  };

  const cancelDownload = async (modelName: string) => {
    try {
      await invoke('builtin_ai_cancel_download', { modelName });
    } catch (error) {
      console.error('Failed to cancel download:', error);
      toast.error(`Could not cancel ${modelName}`);
    }
  };

  const deleteModel = async (modelName: string) => {
    try {
      await invoke('builtin_ai_delete_model', { modelName });
      toast.success(`Model ${modelName} deleted`);
      void fetchModels();
    } catch (error) {
      console.error('Failed to delete model:', error);
      toast.error(tNow('modelManagers.failedToDelete', { model: modelName }));
    }
  };

  return (
    <div className="min-w-0 space-y-3">
      <h4 className="text-sm font-semibold">{t('modelManagers.builtInAiModelsHeading')}</h4>
      {loadFailed && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-af-danger">
          {t('modelManagers.failedToLoadModels')}
          <Button type="button" size="sm" variant="outline" onClick={fetchModels}>{t('common.retry')}</Button>
        </div>
      )}
      {!loadFailed && !models && <Skeleton className="h-24" role="status" aria-label="Loading models" />}
      {!loadFailed && models?.length === 0 && (
        <p className="text-sm text-af-text-3">No built-in models found.</p>
      )}
      <div className={cn('space-y-3', layout === 'dialog' && 'max-h-[50vh] overflow-y-auto p-1')}>
        {models?.map(model => {
          const transfer = transfers[model.name];
          const selected = selectedModel === model.name;
          return (
            <ModelCard
              key={model.name}
              displayName={model.display_name || model.name}
              status={transfer ? 'downloading' : model.status.type}
              progress={transfer?.progress ?? (model.status.type === 'downloading' ? model.status.progress : undefined)}
              transferDetail={transferDetail(transfer)}
              sizeLabel={t('modelManagers.sizeAndTokens', {
                size: formatSummaryModelSizeLabelFromMb(model.size_mb),
                count: model.context_size.toLocaleString(),
              })}
              tagline={model.description}
              selected={selected}
              onSelect={() => onModelSelect(model.name)}
              onDownload={() => void downloadModel(model.name)}
              onCancel={() => void cancelDownload(model.name)}
              onDelete={selected && model.status.type === 'available' ? undefined : () => void deleteModel(model.name)}
            />
          );
        })}
      </div>
    </div>
  );
}
