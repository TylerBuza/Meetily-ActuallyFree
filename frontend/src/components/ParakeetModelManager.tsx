import React, { useState, useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { TranscriptionModelCard } from './shared/ModelCard';
import {
  ParakeetModelInfo,
  ModelStatus,
  ParakeetAPI,
  getModelDisplayInfo,
  getModelDisplayName,
  isVisibleParakeetModel
} from '../lib/parakeet';
import { tNow, useI18n } from '@/i18n';
import { modelDownloadPercent, modelErrorDetail } from '@/lib/model-display';

interface ParakeetModelManagerProps {
  selectedModel?: string;
  saving?: boolean;
  onModelSelect?: (modelName: string) => void | boolean | Promise<void | boolean>;
  className?: string;
  autoSave?: boolean;
}

export function ParakeetModelManager({
  selectedModel,
  saving,
  onModelSelect,
  className = '',
  autoSave = false
}: ParakeetModelManagerProps) {
  const { t } = useI18n();
  const [models, setModels] = useState<ParakeetModelInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloadingModels, setDownloadingModels] = useState<Set<string>>(new Set());

  // Refs for stable callbacks
  const onModelSelectRef = useRef(onModelSelect);
  const autoSaveRef = useRef(autoSave);

  // Progress throttle map to prevent rapid updates
  const progressThrottleRef = useRef<Map<string, { progress: number; timestamp: number }>>(new Map());

  // Update refs when props change
  useEffect(() => {
    onModelSelectRef.current = onModelSelect;
    autoSaveRef.current = autoSave;
  }, [onModelSelect, autoSave]);

  // A translating parent can recreate its callback while discovery is pending.
  // The selection ref above already follows that callback.
  useEffect(() => {
    let disposed = false;
    const initializeModels = async () => {
      try {
        await ParakeetAPI.init();
        if (disposed) return;
        const modelList = await ParakeetAPI.getAvailableModels();
        if (!disposed) setModels(modelList);
      } catch (err) {
        if (disposed) return;
        console.error('Failed to initialize Parakeet:', err);
        const detail = modelErrorDetail(err);
        setError(detail);
        toast.error(tNow('modelManagers.failedToLoadTranscriptionModels'), {
          description: detail || tNow('modelManagers.unknownError'),
          duration: 5000
        });
      } finally {
        if (!disposed) setLoading(false);
      }
    };

    void initializeModels();
    return () => { disposed = true; };
  }, []);

  // Set up event listeners for download progress
  useEffect(() => {
    // The native listeners can finish registering after a section change.
    // Only a mounted manager can act on a selection.
    let disposed = false;
    const listeners = [
      listen<{ modelName: string; progress: number; status?: string }>(
        'parakeet-model-download-progress',
        (event) => {
          if (disposed) return;
          const { modelName, progress, status } = event.payload;
          if (status === 'cancelled') {
            progressThrottleRef.current.delete(modelName);
            setModels(prevModels =>
              prevModels.map(model =>
                model.name === modelName
                  ? { ...model, status: 'Missing' as ModelStatus }
                  : model
              )
            );
            setDownloadingModels(prev => {
              const next = new Set(prev);
              next.delete(modelName);
              return next;
            });
            return;
          }
          const now = Date.now();
          const throttleData = progressThrottleRef.current.get(modelName);

          // Throttle: only update if 300ms passed OR progress jumped by 5%+
          const shouldUpdate = !throttleData ||
            now - throttleData.timestamp > 300 ||
            Math.abs(progress - throttleData.progress) >= 5;

          if (shouldUpdate) {
            progressThrottleRef.current.set(modelName, { progress, timestamp: now });

            setModels(prevModels =>
              prevModels.map(model =>
                model.name === modelName
                  ? { ...model, status: { Downloading: progress } as ModelStatus }
                  : model
              )
            );
          }
        }
      ),
      listen<{ modelName: string }>(
        'parakeet-model-download-complete',
        (event) => {
          if (disposed) return;
          const { modelName } = event.payload;
          setModels(prevModels =>
            prevModels.map(model =>
              model.name === modelName
                ? { ...model, status: 'Available' as ModelStatus }
                : model
            )
          );

          setDownloadingModels(prev => {
            const newSet = new Set(prev);
            newSet.delete(modelName);
            return newSet;
          });

          // Clean up throttle data
          progressThrottleRef.current.delete(modelName);

          // The app-wide transfer listener reports completion even if the
          // user has left Settings. Keep model selection with this manager.
          if (onModelSelectRef.current) {
            onModelSelectRef.current(modelName);
            if (autoSaveRef.current) {
              saveModelSelection(modelName);
            }
          }
        }
      ),
      listen<{ modelName: string; error: string }>(
        'parakeet-model-download-error',
        (event) => {
          if (disposed) return;
          const { modelName, error } = event.payload;

          setModels(prevModels =>
            prevModels.map(model =>
              model.name === modelName
                ? { ...model, status: { Error: error } as ModelStatus }
                : model
            )
          );

          setDownloadingModels(prev => {
            const newSet = new Set(prev);
            newSet.delete(modelName);
            return newSet;
          });

          // Clean up throttle data
          progressThrottleRef.current.delete(modelName);

      toast.error(tNow('modelManagers.failedToDownload', { model: getModelDisplayName(modelName) }), {
            id: `download-${modelName}`,
            description: error,
            duration: 6000,
            action: {
              label: tNow('modelManagers.retry'),
              onClick: () => downloadModel(modelName)
            }
          });
        }
      ),
    ];

    return () => {
      disposed = true;
      for (const listener of listeners) void listener.then(unlisten => unlisten()).catch(console.error);
    };
  }, []); // Empty dependency array - listeners use refs for stable callbacks

  const saveModelSelection = async (modelName: string) => {
    try {
      await invoke('api_save_transcript_config', {
        provider: 'parakeet',
        model: modelName,
        apiKey: null
      });
      return true;
    } catch (error) {
      console.error('Failed to save model selection:', error);
      return false;
    }
  };

  const cancelDownload = async (modelName: string) => {
    try {
      const cancelled = await ParakeetAPI.cancelDownload(modelName);
      if (!cancelled) return;

      setDownloadingModels(prev => {
        const newSet = new Set(prev);
        newSet.delete(modelName);
        return newSet;
      });

      setModels(prevModels =>
        prevModels.map(model =>
          model.name === modelName
            ? { ...model, status: 'Missing' as ModelStatus }
            : model
        )
      );

      // Clean up throttle data
      progressThrottleRef.current.delete(modelName);

    } catch (err) {
      console.error('Failed to cancel download:', err);
      toast.error(tNow('modelManagers.failedToCancelDownload'), {
        description: modelErrorDetail(err) || tNow('modelManagers.unknownError'),
        duration: 4000
      });
    }
  };

  const downloadModel = async (modelName: string) => {
    if (downloadingModels.has(modelName)) return;

    try {
      setDownloadingModels(prev => new Set([...prev, modelName]));

      setModels(prevModels =>
        prevModels.map(model =>
          model.name === modelName
            ? { ...model, status: { Downloading: 0 } as ModelStatus }
            : model
        )
      );

      toast.info(tNow('modelManagers.downloadingModel', { model: getModelDisplayName(modelName) }), {
        id: `download-${modelName}`,
        description: 'This may take a few minutes',
        duration: 5000  // Auto-dismiss after 5 seconds
      });

      await ParakeetAPI.downloadModel(modelName);
    } catch (err) {
      console.error('Download failed:', err);
      setDownloadingModels(prev => {
        const newSet = new Set(prev);
        newSet.delete(modelName);
        return newSet;
      });

      const errorMessage = String(err);
      setModels(prev =>
        prev.map(model =>
          model.name === modelName ? { ...model, status: { Error: errorMessage } } : model
        )
      );
    }
  };

  const selectModel = async (modelName: string) => {
    if (onModelSelect) {
      const accepted = await onModelSelect(modelName);
      if (accepted === false) return;
    }

    if (autoSave) {
      const saved = await saveModelSelection(modelName);
      if (!saved) return;
    }

    toast.success(tNow('modelManagers.switchedTo', { model: getModelDisplayName(modelName) }), {
      duration: 3000
    });
  };

  const deleteModel = async (modelName: string) => {
    try {
      await ParakeetAPI.deleteCorruptedModel(modelName);

      // Refresh models list
      const modelList = await ParakeetAPI.getAvailableModels();
      setModels(modelList);

      toast.success(tNow('modelManagers.modelDeleted', { model: getModelDisplayName(modelName) }), {
        description: tNow('modelManagers.modelRemovedToFreeSpace'),
        duration: 3000
      });

      // If deleted model was selected, clear selection
      if (selectedModel === modelName && onModelSelect) {
        onModelSelect('');
      }
    } catch (err) {
      console.error('Failed to delete model:', err);
      toast.error(tNow('modelManagers.failedToDelete', { model: getModelDisplayName(modelName) }), {
        description: modelErrorDetail(err) || tNow('modelManagers.deleteFailed'),
        duration: 4000
      });
    }
  };

  if (loading) {
    return (
      <div className={`space-y-3 ${className}`}>
        <div className="animate-pulse space-y-3">
          <div className="h-20 bg-af-panel-2 rounded-lg"></div>
          <div className="h-20 bg-af-panel-2 rounded-lg"></div>
        </div>
      </div>
    );
  }

  if (error !== null) {
    return (
      <div className={`bg-af-danger/10 border border-af-danger/35 rounded-lg p-4 ${className}`}>
        <p className="text-sm text-af-danger">{t('modelManagers.failedToLoadModels')}</p>
        <p className="mt-1 text-xs text-af-danger [overflow-wrap:anywhere]">{error}</p>
      </div>
    );
  }

  const visibleModels = models.filter(m => isVisibleParakeetModel(m.name));
  const recommended = (model: ParakeetModelInfo) => !!getModelDisplayInfo(model.name)?.recommended;
  visibleModels.sort((a, b) => Number(recommended(b)) - Number(recommended(a)));

  return (
    <div className={`space-y-3 ${className}`}>
      {visibleModels.map((model) => (
        <TranscriptionModelCard
          key={model.name}
          model={model}
          displayName={getModelDisplayName(model.name, t)}
          tagline={getModelDisplayInfo(model.name, t)?.tagline ?? model.description}
          selected={selectedModel === model.name}
          saving={saving}
          recommended={recommended(model)}
          onSelect={() => selectModel(model.name)}
          onDownload={() => downloadModel(model.name)}
          onCancel={() => cancelDownload(model.name)}
          onDelete={() => deleteModel(model.name)}
        />
      ))}
    </div>
  );
}
