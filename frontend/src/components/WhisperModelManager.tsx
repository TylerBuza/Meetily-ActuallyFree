import React, { useState, useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { Target, Zap } from 'lucide-react';
import { TranscriptionModelCard } from './shared/ModelCard';
import {
  ModelInfo,
  ModelStatus,
  getModelPerformanceBadge,
  isQuantizedModel,
  getModelTagline,
  WhisperAPI
} from '../lib/whisper';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { tNow, useI18n, type MessageKey } from '@/i18n';
import { modelDownloadPercent, modelErrorDetail } from '@/lib/model-display';

// These are native catalogue values, shared with the model selection logic.
const ACCURACY_KEYS = {
  High: 'modelManagers.accuracyHigh',
  Good: 'modelManagers.accuracyGood',
  Decent: 'modelManagers.accuracyDecent',
} as const satisfies Record<ModelInfo['accuracy'], MessageKey>;

const SPEED_KEYS = {
  Slow: 'modelManagers.speedSlow',
  Medium: 'modelManagers.speedMedium',
  Fast: 'modelManagers.speedFast',
  'Very Fast': 'modelManagers.speedVeryFast',
} as const satisfies Record<ModelInfo['speed'], MessageKey>;

interface ModelManagerProps {
  selectedModel?: string;
  saving?: boolean;
  onModelSelect?: (modelName: string) => void | boolean | Promise<void | boolean>;
  className?: string;
  autoSave?: boolean;
}

export function ModelManager({
  selectedModel,
  saving,
  onModelSelect,
  className = '',
  autoSave = false
}: ModelManagerProps) {
  const { t } = useI18n();
  const [models, setModels] = useState<ModelInfo[]>([]);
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

  // Native discovery knows which transfers are still running after a remount.
  // A cached list of names could turn a failed download into a stuck 0% bar.
  useEffect(() => {
    let disposed = false;
    const initializeModels = async () => {
      try {
        await WhisperAPI.init();
        if (disposed) return;
        const modelList = await WhisperAPI.getAvailableModels();
        if (!disposed) setModels(modelList);
      } catch (err) {
        if (disposed) return;
        console.error('Failed to initialize Whisper:', err);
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
    // Registration crosses the native bridge. Closing Settings can precede
    // its response; a retired manager must never select a completed model.
    let disposed = false;
    const listeners = [
      listen<{ modelName: string; progress: number }>(
        'model-download-progress',
        (event) => {
          if (disposed) return;
          const { modelName, progress } = event.payload;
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
      listen<{ modelName: string; postCallManaged?: boolean }>(
        'model-download-complete',
        (event) => {
          if (disposed) return;
          const { modelName } = event.payload;
          const displayName = getDisplayName(modelName);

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

          // Optional setup owns its native post-call activation and notification.
          // A model manager in another view must not also change the live model.
          if (event.payload.postCallManaged) return;

          toast.success(tNow('modelManagers.modelReady', { model: displayName }), {
            id: `download-${modelName}`,
            description: tNow('modelManagers.modelDownloadedReady'),
            duration: 4000
          });

          // Auto-select after download using stable refs
          if (onModelSelectRef.current) {
            onModelSelectRef.current(modelName);
            if (autoSaveRef.current) {
              saveModelSelection(modelName);
            }
          }
        }
      ),
      listen<{ modelName: string; error: string; postCallManaged?: boolean }>(
        'model-download-error',
        (event) => {
          if (disposed) return;
          const { modelName, error } = event.payload;
          // The worker reports Cancel through its error channel. The cancel
          // command resets the card and owns the single cancellation notice.
          if (error === 'Download cancelled by user') return;
          const displayName = getDisplayName(modelName);

          setModels(prevModels =>
            prevModels.map(model =>
              model.name === modelName
                ? { ...model, status: (error.startsWith('Model downloaded, but could not enable it:') ? 'Available' : { Error: error }) as ModelStatus }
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

          if (event.payload.postCallManaged) return;

          toast.error(`Failed to download ${displayName}`, {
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
        provider: 'localWhisper',
        model: modelName,
        apiKey: null
      });
      return true;
    } catch (error) {
      console.error('Failed to save model selection:', error);
      return false;
    }
  };

  useEffect(() => {
    let disposed = false;
    const stop = listen<string>('optional-model-removed', async ({ payload }) => {
      if (payload !== 'whisper') return;
      try {
        const models = await WhisperAPI.getAvailableModels();
        if (!disposed) setModels(models);
      } catch (error) { console.error('Could not refresh models after uninstall:', error); }
    });
    return () => { disposed = true; void stop.then(unlisten => unlisten()).catch(console.error); };
  }, []);

  const cancelDownload = async (modelName: string) => {
    const displayName = getDisplayName(modelName);

    try {
      await WhisperAPI.cancelDownload(modelName);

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

      toast.info(tNow('modelManagers.downloadCancelled', { model: displayName }), {
        id: `download-${modelName}`,
        duration: 3000
      });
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

    const displayName = getDisplayName(modelName);

    try {
      setDownloadingModels(prev => new Set([...prev, modelName]));

      setModels(prevModels =>
        prevModels.map(model =>
          model.name === modelName
            ? { ...model, status: { Downloading: 0 } as ModelStatus }
            : model
        )
      );

      toast.info(tNow('modelManagers.downloadingModel', { model: displayName }), {
        id: `download-${modelName}`,
        description: 'This may take a few minutes',
        duration: 5000
      });

      await WhisperAPI.downloadModel(modelName);
    } catch (err) {
      if (String(err).endsWith('Download cancelled by user')) return;
      console.error('Download failed:', err);
      setDownloadingModels(prev => {
        const newSet = new Set(prev);
        newSet.delete(modelName);
        return newSet;
      });

      const errorMessage = modelErrorDetail(err) || tNow('modelManagers.downloadFailed');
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

    const displayName = getDisplayName(modelName);
    toast.success(tNow('modelManagers.switchedTo', { model: displayName }), {
      duration: 3000
    });
  };

  const deleteModel = async (modelName: string) => {
    const displayName = getDisplayName(modelName);

    try {
      await WhisperAPI.deleteCorruptedModel(modelName);

      // Refresh models list
      const modelList = await WhisperAPI.getAvailableModels();
      setModels(modelList);

      toast.success(tNow('modelManagers.modelDeleted', { model: displayName }), {
        description: tNow('modelManagers.modelRemovedToFreeSpace'),
        duration: 3000
      });

      // If deleted model was selected, clear selection
      if (selectedModel === modelName && onModelSelect) {
        onModelSelect('');
      }
    } catch (err) {
      console.error('Failed to delete model:', err);
      toast.error(tNow('modelManagers.failedToDelete', { model: displayName }), {
        description: modelErrorDetail(err) || tNow('modelManagers.deleteFailed'),
        duration: 4000
      });
    }
  };

  const getDisplayName = (modelName: string): string => {
    const modelNameMapping: { [key: string]: string } = {
      "small": "Small",
      "medium-q5_0": "Medium",
      "large-v3-q5_0": "Large V3 Compressed",
      "large-v3-turbo": "Large V3 Turbo",
      "large-v3": "Large V3"
    };

    const basicModelNames = ["small", "medium-q5_0", "large-v3-q5_0", "large-v3-turbo", "large-v3"];
    if (basicModelNames.includes(modelName)) {
      return modelNameMapping[modelName] || modelName;
    }
    return `Whisper ${modelName}`;
  };

  if (loading) {
    return (
      <div className={`space-y-3 ${className}`}>
        <div className="animate-pulse space-y-3">
          <div className="h-20 bg-af-panel-2 rounded-lg"></div>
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

  const basicModelNames = ["small", "medium-q5_0", "large-v3-q5_0", "large-v3-turbo", "large-v3"];
  const basicModels = models.filter(m => basicModelNames.includes(m.name))
    .sort((a, b) => basicModelNames.indexOf(a.name) - basicModelNames.indexOf(b.name));
  const advancedModels = models.filter(m => !basicModelNames.includes(m.name));

  const card = (model: ModelInfo) => (
    <TranscriptionModelCard
      key={model.name}
      model={model}
      displayName={getDisplayName(model.name)}
      tagline={getModelTagline(model.name, model.speed, model.accuracy, t)}
      selected={selectedModel === model.name}
      saving={saving}
      badge={isQuantizedModel(model.name) ? getModelPerformanceBadge(model.name, t) : undefined}
      onSelect={() => selectModel(model.name)}
      onDownload={() => downloadModel(model.name)}
      onCancel={() => cancelDownload(model.name)}
      onDelete={() => deleteModel(model.name)}
    >
      <span className="inline-flex items-center gap-1"><Target size={14} /> {t(model.accuracy === 'High' ? 'modelManagers.accuracyHigh' : model.accuracy === 'Good' ? 'modelManagers.accuracyGood' : 'modelManagers.accuracyDecent')}</span>
      <span className="inline-flex items-center gap-1"><Zap size={14} /> {t(model.speed === 'Very Fast' ? 'modelManagers.speedVeryFast' : model.speed === 'Fast' ? 'modelManagers.speedFast' : model.speed === 'Medium' ? 'modelManagers.speedMedium' : 'modelManagers.speedSlow')}</span>
    </TranscriptionModelCard>
  );

  return (
    <div className={`space-y-3 ${className}`}>
      {basicModels.map(card)}
      {advancedModels.length > 0 && (
        <Accordion type="single" collapsible className="w-full">
          <AccordionItem value="advanced-models">
            <AccordionTrigger>{t('modelManagers.advancedModels')}</AccordionTrigger>
            <AccordionContent>
              <div className="space-y-3 pt-1">{advancedModels.map(card)}</div>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      )}

      {selectedModel && (
        <p className="text-center text-xs text-af-text-3 [overflow-wrap:anywhere]">
          {t('modelManagers.usingModelForTranscription', { model: getDisplayName(selectedModel) })}
        </p>
      )}
    </div>
  );
}
