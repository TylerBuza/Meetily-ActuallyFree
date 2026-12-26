'use client';

import { useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { useDiarizationEngine } from '@/hooks/useDiarizationEngine';
import { useConfig } from '@/contexts/ConfigContext';
import { usePostCallJobs, type RetranscriptionJob } from '@/contexts/PostCallJobsContext';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { fieldClass } from '@/components/ui/input';
import { PostCallHandoffCard } from '@/components/PostCallHandoffCard';
import type { RawModelInfo } from '@/hooks/useTranscriptionModels';
import { isVisibleParakeetModel } from '@/lib/parakeet';

const COHERE_LANGUAGES = new Set(['en', 'zh', 'de', 'es', 'ko', 'fr', 'ja', 'pt', 'pl', 'nl', 'ar', 'it', 'vi', 'el']);

function cohereLanguage(language: string | null): string | null {
  if (!language || language === 'auto' || !COHERE_LANGUAGES.has(language)) return null;
  return language;
}

interface ModelChoice {
  provider: 'whisper' | 'parakeet' | 'cohere-local';
  name: string;
}

interface PostCallTranscriptConfig {
  provider: 'live' | 'whisper' | 'parakeet' | 'cohere-local';
  model: string;
}

const handoffActionClass = 'h-auto min-h-11 whitespace-normal px-5 py-2.5 [overflow-wrap:anywhere]';

async function resolveEnhancementModel(
  configuredProvider?: string,
  configuredModel?: string,
): Promise<ModelChoice> {
  const [whisperModels, parakeetModels, cohereModels] = await Promise.all([
    invoke<RawModelInfo[]>('whisper_get_available_models').catch(() => []),
    invoke<RawModelInfo[]>('parakeet_get_available_models').catch(() => []),
    invoke<RawModelInfo[]>('cohere_get_available_models').then((models) => models ?? []).catch(() => []),
  ]);
  const available: ModelChoice[] = [
    ...parakeetModels
      .filter((model) => model.status === 'Available' && isVisibleParakeetModel(model.name))
      .map((model) => ({ provider: 'parakeet' as const, name: model.name })),
    ...whisperModels
      .filter((model) => model.status === 'Available')
      .map((model) => ({ provider: 'whisper' as const, name: model.name })),
    ...cohereModels
      .filter((model) => model.status === 'Available')
      .map((model) => ({ provider: 'cohere-local' as const, name: model.name })),
  ];
  const normalizedProvider = configuredProvider === 'localWhisper'
    ? 'whisper'
    : configuredProvider;
  const configured = available.find(
    (model) => model.provider === normalizedProvider && model.name === configuredModel,
  );
  if (configured) return configured;
  if (normalizedProvider === 'cohere-local') {
    throw new Error('The selected Cohere model is not installed. Install it before enhancement.');
  }
  if (normalizedProvider === 'whisper' || normalizedProvider === 'parakeet') {
    const sameProvider = available.find((model) => model.provider === normalizedProvider);
    if (sameProvider) return sameProvider;
    throw new Error(`No downloaded ${normalizedProvider} model is available for enhancement.`);
  }
  const localDefault = available.find((model) => model.provider === 'parakeet')
    ?? available.find((model) => model.provider === 'whisper')
    ?? available[0];
  if (localDefault) return localDefault;
  throw new Error('No downloaded transcription model is available for post-call enhancement.');
}

/** Only collect choices here. The queue owns both native passes and the sidebar
 * shows their progress so the recording dock stays available to the next call. */
export function PostCallProcessingWorker({
  meetingId, meetingFolderPath, previous, keep,
}: {
  meetingId: string;
  meetingFolderPath?: string | null;
  previous?: Pick<RetranscriptionJob, 'message' | 'transcriptSaved'>;
  keep: () => void;
}) {
  const jobs = usePostCallJobs()!;
  const { selectedLanguage, transcriptModelConfig } = useConfig();
  const { engine, isNemotron, error: engineError } = useDiarizationEngine(true);
  const [speakerCount, setSpeakerCount] = useState('2');
  const [autoDetectSpeakers, setAutoDetectSpeakers] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = jobs.admitting.has(meetingId);
  const submittingRef = useRef(false);
  const speakersOnly = !!previous?.transcriptSaved;

  const start = async () => {
    if (submitting || submittingRef.current || !engine) return;
    const count = isNemotron || autoDetectSpeakers ? null : Number(speakerCount);
    if (count !== null && (!Number.isInteger(count) || count < 1 || count > 20)) {
      setError('Enter the total number of speakers, from 1 to 20.');
      return;
    }
    if (!meetingFolderPath) {
      setError('The recording folder is unavailable for enhancement.');
      return;
    }
    submittingRef.current = true;
    setError(null);
    try {
      await jobs.enqueue(meetingId, async () => {
        let model: ModelChoice | null = null;
        if (!speakersOnly) {
          const config = await invoke<PostCallTranscriptConfig>('api_get_post_call_transcript_config')
            .catch(() => ({ provider: 'live' as const, model: '' }));
          const selected = config.provider === 'live' ? transcriptModelConfig : config;
          model = await resolveEnhancementModel(selected?.provider, selected?.model);
        }
        return {
          meetingFolderPath, model: model?.name ?? null, provider: model?.provider ?? null,
          language: model?.provider === 'cohere-local'
            ? cohereLanguage(selectedLanguage)
            : model?.provider === 'whisper' && selectedLanguage !== 'auto' ? selectedLanguage || null : null,
          postCall: { engine, numSpeakers: count, speakersOnly },
        };
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message);
      toast.error('Could not queue post-call processing', { description: message });
    } finally {
      submittingRef.current = false;
    }
  };

  const choiceClass = (selected: boolean) => cn(
    'h-9 rounded-lg border text-sm font-semibold transition-colors',
    selected
      ? 'border-af-accent bg-af-accent text-af-on-accent'
      : 'border-af-border bg-af-panel-2 text-af-text-2 hover:border-af-border-strong hover:bg-af-hover hover:text-af-text',
  );
  const detail = previous?.message ?? (isNemotron
    ? 'Automatically identify up to 8 speakers from the full recording.'
    : 'Include yourself. A real count labels speakers more accurately.');
  const submitLabel = speakersOnly ? 'Retry speakers' : previous ? 'Retry' :
    isNemotron ? 'Auto-detect & continue' : 'Continue';

  return (
    <PostCallHandoffCard
      centered
      busy={submitting}
      onDismiss={submitting ? undefined : keep}
      title={submitting ? 'Adding to the queue…' : isNemotron
        ? 'Identify speakers with Nemotron' : 'How many people spoke?'}
      detail={submitting ? undefined : detail}
    >
      {!submitting && <div className="space-y-3">
        {engineError && <p role="alert" className="text-sm text-af-danger">{engineError}</p>}
        {!engine && !engineError && (
          <p role="status" className="text-sm text-af-text-3">Loading diarization settings…</p>
        )}
        {engine && !isNemotron && (
          <>
            <div className="grid grid-cols-4 gap-2">
              {[1, 2, 3, 4, 5, 6, 7, 8].map((count) => (
                <button
                  key={count}
                  type="button"
                  className={choiceClass(!autoDetectSpeakers && speakerCount === String(count))}
                  onClick={() => {
                    setSpeakerCount(String(count));
                    setAutoDetectSpeakers(false);
                    setError(null);
                  }}
                >
                  {count}
                </button>
              ))}
              <button
                type="button"
                className={`col-span-4 ${choiceClass(autoDetectSpeakers)}`}
                onClick={() => {
                  setAutoDetectSpeakers(true);
                  setError(null);
                }}
              >
                Auto-detect
              </button>
            </div>
            <input
              type="number"
              min={1}
              max={20}
              value={autoDetectSpeakers ? '' : speakerCount}
              placeholder={autoDetectSpeakers ? 'Speakers will be detected automatically' : undefined}
              onFocus={() => setAutoDetectSpeakers(false)}
              onChange={(event) => {
                setSpeakerCount(event.target.value);
                setAutoDetectSpeakers(false);
              }}
              className={cn(fieldClass, 'h-9')}
              aria-label="Total number of speakers"
            />
          </>
        )}
        {(error || jobs.error) && <p role="alert" className="text-sm text-af-danger">{error || jobs.error}</p>}
        <div className="mx-auto grid w-full max-w-64 gap-2">
          <Button variant="ghost" className={handoffActionClass} onClick={keep}>
            {speakersOnly ? 'Keep saved transcript' : 'Keep live transcript'}
          </Button>
          {jobs.error
            ? <Button className={handoffActionClass} onClick={() => void jobs.refresh()}>Retry connection</Button>
            : <Button className={handoffActionClass} disabled={!engine} onClick={() => void start()}>{submitLabel}</Button>}
        </div>
      </div>}
    </PostCallHandoffCard>
  );
}
