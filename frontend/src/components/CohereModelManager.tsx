import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { toast } from 'sonner';
import { Button } from './ui/button';
import { Progress } from './ui/progress';
import { Spinner } from './ui/spinner';
import type { RawModelInfo } from '@/hooks/useTranscriptionModels';
import { OPTIONAL_MODEL_PREFERENCES_CHANGED } from '@/lib/optional-model-activation';

interface CohereModelManagerProps {
  selectedModel?: string;
  onModelSelect: (model: string) => void;
  saving?: boolean;
}

/** Local-only Cohere model installation for Post-Call/Retranscription. */
export function CohereModelManager({ selectedModel, onModelSelect, saving = false }: CohereModelManagerProps) {
  const [models, setModels] = useState<RawModelInfo[]>([]);
  const [busyModel, setBusyModel] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setModels(await invoke<RawModelInfo[]>('cohere_get_available_models'));
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, []);

  useEffect(() => {
    void refresh();
    let disposed = false;
    const unlisten = listen<{ modelName: string; progress: number }>('cohere-model-download-progress', (event) => {
      if (!disposed && event.payload.modelName === busyModel) setProgress(event.payload.progress);
    });
    return () => {
      disposed = true;
      void unlisten.then((stop) => stop());
    };
  }, [refresh, busyModel]);

  const download = async (modelName: string) => {
    setBusyModel(modelName);
    setProgress(0);
    setError(null);
    try {
      await invoke('cohere_download_model', { modelName, enablePostCall: true });
      await refresh();
      onModelSelect(modelName);
      toast.success('Cohere model installed and enabled for post-call');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyModel(null);
    }
  };

  const uninstall = async () => {
    setBusyModel('cohere');
    setError(null);
    try {
      await invoke('uninstall_optional_model', { model: 'cohere' });
      await refresh();
      onModelSelect('');
      window.dispatchEvent(new Event(OPTIONAL_MODEL_PREFERENCES_CHANGED));
      toast.success('Cohere models removed');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusyModel(null);
    }
  };

  const busy = saving || busyModel !== null;
  return (
    <div className="space-y-3 border-t border-af-border pt-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-af-text-3">Local GGUF models · Post-Call/Retranscription only</p>
        {models.some((model) => model.status === 'Available') && (
          <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" disabled={busy} onClick={() => void uninstall()}>
            Remove Cohere
          </Button>
        )}
      </div>
      {models.map((model) => {
        const available = model.status === 'Available';
        const downloading = busyModel === model.name;
        return (
          <div key={model.name} className="space-y-2 rounded-lg border border-af-border bg-af-panel p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-medium [overflow-wrap:anywhere]">{model.name}</p>
                <p className="text-xs text-af-text-3">{Math.round(model.size_mb)} MB · {available ? 'Installed' : 'Not installed'}</p>
              </div>
              {available ? (
                <Button
                  type="button"
                  variant={selectedModel === model.name ? 'default' : 'outline'}
                  size="sm"
                  disabled={busy}
                  onClick={() => onModelSelect(model.name)}
                >
                  {selectedModel === model.name ? 'Selected' : 'Use for post-call'}
                </Button>
              ) : (
                <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void download(model.name)}>
                  {downloading ? <Spinner className="mr-2 h-4 w-4" /> : null}
                  {downloading ? 'Installing…' : 'Install'}
                </Button>
              )}
            </div>
            {downloading && <Progress aria-label={`Cohere ${model.name} download progress`} value={progress} />}
          </div>
        );
      })}
      {error && <p role="alert" className="text-xs text-af-danger [overflow-wrap:anywhere]">{error}</p>}
    </div>
  );
}
