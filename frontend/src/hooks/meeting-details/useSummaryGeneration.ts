import { useState, useCallback, useEffect, useRef } from 'react';
import { Transcript, Summary } from '@/types';
import { ModelConfig } from '@/components/ModelSettingsModal';
import { watchSummary, type SummarySnapshot, type SummaryStatus } from '@/lib/summary-watch';
import { parseSummaryData } from '@/lib/summary-markdown';
import { waitForTemplateChange } from '@/lib/summary-templates';
import { invoke as invokeTauri } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import Analytics from '@/lib/analytics';
import { isOllamaNotInstalledError } from '@/lib/utils';
import { BuiltInModelInfo } from '@/lib/builtin-ai';
import {
  CLAUDE_CODE_INSTALL_URL,
  claudeCliBlockingReason,
  getClaudeCliStatus,
} from '@/lib/claude-cli';
import {
  detectAndCacheSummaryLanguage,
  readMeetingSummaryLanguage,
  readCachedDetectedSummaryLanguage,
} from '@/lib/summary-language-preferences';

/**
 * The Claude Code CLI provider depends on software outside this app, so it can
 * be missing or signed out at any time. Checking up front turns that into an
 * actionable message instead of a backend failure part-way through a summary.
 *
 * Returns null when summaries can run.
 */
async function claudeCliPreflight(): Promise<{ message: string; installed: boolean } | null> {
  try {
    const status = await getClaudeCliStatus();
    const message = claudeCliBlockingReason(status);
    return message ? { message, installed: status.installed } : null;
  } catch (error) {
    return {
      message: error instanceof Error ? error.message : String(error),
      installed: false,
    };
  }
}

async function resolveSummaryLanguage(
  meetingId: string,
  transcriptTexts: string[],
  isCurrent: () => boolean,
): Promise<string | null> {
  try {
    const perMeeting = await readMeetingSummaryLanguage(meetingId);
    if (perMeeting.language) return perMeeting.language;
  } catch (err) {
    if (!isCurrent()) return null;
    console.warn('Failed to load meeting summary language:', err);
    toast.warning('Could not load saved summary language', {
      description: 'Using Auto for this generation.',
    });
  }

  if (!isCurrent()) return null;
  try {
    const cachedDetected = await readCachedDetectedSummaryLanguage(meetingId);
    if (cachedDetected) return cachedDetected;
  } catch (err) {
    console.warn('Failed to load cached detected summary language:', err);
  }

  if (!isCurrent()) return null;
  try {
    const detection = await detectAndCacheSummaryLanguage(meetingId, transcriptTexts);
    if (!isCurrent()) return null;
    if (detection.reason === 'tie') {
      toast.warning('Bilingual transcript detected', {
        description: 'Pick a summary language manually if Auto chooses the wrong fallback.',
      });
    }
    return detection.language;
  } catch (err) {
    console.warn('Failed to detect transcript summary language:', err);
    return null;
  }
}

type StartResponse = { process_id: string };
// A route remount can precede the start acknowledgement (and even the pending
// row). Join only that short IPC window; the native worker owns the job itself.
const pendingStarts = new Map<string, Promise<StartResponse>>();

interface UseSummaryGenerationProps {
  meeting: any;
  transcripts: Transcript[];
  modelConfig: ModelConfig;
  isModelConfigLoading: boolean;
  /** null lets the native worker use the saved default, even on a cold start. */
  templateOverride: string | null;
  onMeetingUpdated?: () => Promise<void>;
  setAiSummary: (summary: Summary | null, canAutoGenerate?: boolean) => void;
  onOpenModelSettings?: () => void;
  /** Tidies each line before it is sent (Labs clean transcript). The saved transcript is not changed. */
  cleanText?: (text: string) => string;
}

export function useSummaryGeneration({
  meeting,
  transcripts,
  modelConfig,
  isModelConfigLoading,
  templateOverride,
  onMeetingUpdated,
  setAiSummary,
  onOpenModelSettings,
  cleanText,
}: UseSummaryGenerationProps) {
  const [summaryStatus, setSummaryStatus] = useState<SummaryStatus>('checking');
  const [summaryError, setSummaryError] = useState<string | null>(null);

  const [userEdited, setUserEdited] = useState(false);
  const [actionSource, setActionSource] = useState<SummarySnapshot | null>(null);
  const [statusUnavailable, setStatusUnavailable] = useState(false);
  const watchRef = useRef<ReturnType<typeof watchSummary> | null>(null);
  const activeMeetingIdRef = useRef(meeting.id);
  const activeProcessIdRef = useRef<string | null>(null);
  const startingRef = useRef<Promise<StartResponse> | null>(null);
  const mountedRef = useRef(true);
  const summaryRequestGenerationRef = useRef(0);
  const setAiSummaryRef = useRef(setAiSummary);
  const cleanTextRef = useRef(cleanText);
  cleanTextRef.current = cleanText;
  const onMeetingUpdatedRef = useRef(onMeetingUpdated);
  setAiSummaryRef.current = setAiSummary;
  onMeetingUpdatedRef.current = onMeetingUpdated;
  activeMeetingIdRef.current = meeting.id;

  // Initial hydration, recovery and local generation share a single reader.
  // A progress event only wakes it: the committed snapshot decides the result.
  const observe = useCallback((meetingId: string, startedId?: string, startFailure?: string) => {
    watchRef.current?.dispose();
    activeProcessIdRef.current = startedId ?? null;
    if (!startedId) setSummaryStatus('checking');
    setStatusUnavailable(false);
    let first = true;
    watchRef.current = watchSummary(meetingId, (snapshot, pending) => {
      if (activeMeetingIdRef.current !== meetingId) return;
      const { status, process_id, error } = snapshot;
      const tracked = !!process_id && process_id === activeProcessIdRef.current;
      const local = tracked && process_id === startedId;
      setStatusUnavailable(false);
      setSummaryError(null);
      if (pending) {
        activeProcessIdRef.current = process_id;
        if (first || !tracked) {
          setSummaryStatus(snapshot.data ? 'regenerating' : 'processing');
          setUserEdited(!!snapshot.userEdited);
          setAiSummaryRef.current(parseSummaryData(snapshot.data), false);
        }
        first = false;
        return;
      }

      activeProcessIdRef.current = null;
      const data = parseSummaryData(snapshot.data);
      setUserEdited(!!snapshot.userEdited);
      setActionSource(status === 'completed' && snapshot.actionVersion && !snapshot.userEdited
        ? { ...snapshot, data } : null);
      setAiSummaryRef.current(data, status === 'idle' && !data && !startedId && !startFailure);
      if (first && startFailure) {
        setSummaryStatus('error');
        setSummaryError(startFailure);
        return;
      }
      if (status === 'cancelled') {
        setSummaryStatus('idle');
        if (tracked) toast.info('Summary generation stopped');
        return;
      }
      if (status === 'failed' || status === 'error' || (status === 'completed' && !data)) {
        const message = error || (status === 'completed'
          ? 'Summary completed without content. Please retry.'
          : 'Summary generation failed. Please retry.');
        setSummaryStatus('error');
        setSummaryError(message);
        if (local) {
          toast.error(data ? 'Failed to regenerate summary' : 'Failed to generate summary', {
            description: data ? `${message} Your previous summary has been restored.` : message,
          });
          if (/model.*required/i.test(message)) onOpenModelSettings?.();
          void Analytics.trackSummaryGenerationCompleted(modelConfig.provider, modelConfig.model, false, undefined, message);
        }
        return;
      }

      setSummaryStatus(data ? 'completed' : 'idle');
      if (tracked && status === 'completed') {
        if (local) {
          toast.success('Summary generated successfully!');
          void Analytics.trackSummaryGenerationCompleted(modelConfig.provider, modelConfig.model, true);
        }
        void onMeetingUpdatedRef.current?.().catch((e) => console.warn('Meeting refresh failed:', e));
      }
    }, () => {
      if (activeMeetingIdRef.current !== meetingId) return;
      // Keep Stop available for a known run even when status IPC is down.
      setStatusUnavailable(true);
    });
  }, [modelConfig.provider, modelConfig.model, onOpenModelSettings]);
  const observeRef = useRef(observe);
  observeRef.current = observe;

  useEffect(() => {
    summaryRequestGenerationRef.current += 1;
    mountedRef.current = true;
    let disposed = false;
    setSummaryError(null);
    setStatusUnavailable(false);
    const starting = pendingStarts.get(meeting.id);
    if (starting) {
      startingRef.current = starting;
      setSummaryStatus('processing');
      const resume = (response?: StartResponse) => {
        if (disposed || activeMeetingIdRef.current !== meeting.id) return;
        startingRef.current = null;
        observeRef.current(meeting.id, response?.process_id);
      };
      void starting.then(resume, () => resume());
    } else {
      observeRef.current(meeting.id);
    }
    let unlisten: (() => void) | undefined;
    (async () => {
      try {
        const { listen } = await import('@tauri-apps/api/event');
        const registeredUnlisten = await listen<{
          meetingId: string;
          processId: string;
          stage: string;
        }>('summary-progress', (event) => {
          const { meetingId, processId, stage } = event.payload;
          if (disposed || activeMeetingIdRef.current !== meetingId || meetingId !== meeting.id) return;
          if (!processId || processId !== activeProcessIdRef.current) return;

          if (stage === 'preparing' || stage === 'generating') {
            setSummaryStatus((prev) =>
              prev === 'regenerating' ? 'regenerating' : stage === 'generating' ? 'summarizing' : 'processing'
            );
            return;
          }
          void watchRef.current?.refresh();
        });
        if (disposed) {
          registeredUnlisten();
        } else {
          unlisten = registeredUnlisten;
        }
      } catch (e) {
        console.warn('summary-progress listener unavailable:', e);
      }
    })();
    return () => {
      disposed = true;
      mountedRef.current = false;
      startingRef.current = null;
      activeProcessIdRef.current = null;
      watchRef.current?.dispose();
      watchRef.current = null;
      unlisten?.();
    };
  }, [meeting.id]);

  // Helper to get status message
  const getSummaryStatusMessage = useCallback((status: SummaryStatus) => {
    switch (status) {
      case 'processing':
        return 'Processing transcript...';
      case 'summarizing':
        return 'Generating summary...';
      case 'regenerating':
        return 'Regenerating summary...';
      case 'completed':
        return 'Summary completed';
      case 'error':
        return 'Error generating summary';
      default:
        return '';
    }
  }, []);

  // Unified summary processing logic
  const processSummary = useCallback(async ({
    transcriptText,
    transcriptTexts,
    customPrompt = '',
    isRegeneration = false,
    requestGeneration: providedRequestGeneration,
  }: {
    transcriptText: string;
    transcriptTexts?: string[];
    customPrompt?: string;
    isRegeneration?: boolean;
    requestGeneration?: number;
  }): Promise<boolean> => {
    const requestMeetingId = meeting.id;
    const requestGeneration = providedRequestGeneration ?? ++summaryRequestGenerationRef.current;
    const isCurrentRequest = () =>
      mountedRef.current && activeMeetingIdRef.current === requestMeetingId &&
      summaryRequestGenerationRef.current === requestGeneration;
    if (!isCurrentRequest()) return false;

    setSummaryStatus(isRegeneration ? 'regenerating' : 'processing');
    setSummaryError(null);
    let backendAccepted = false;
    let submitted = false;

    try {
      if (!transcriptText.trim()) {
        throw new Error('No transcript text available. Please add some text first.');
      }

      // Calculate time since recording
      const timeSinceRecording = (Date.now() - new Date(meeting.created_at).getTime()) / 60000; // minutes

      // Track summary generation started
      await Analytics.trackSummaryGenerationStarted(
        modelConfig.provider,
        modelConfig.model,
        transcriptText.length,
        timeSinceRecording
      );
      if (!isCurrentRequest()) return false;

      // Track custom prompt usage if present
      if (customPrompt.trim().length > 0) {
        await Analytics.trackCustomPromptUsed(customPrompt.trim().length);
        if (!isCurrentRequest()) return false;
      }

      // Show toast notification for generation start
      toast.info(`${isRegeneration ? 'Regenerating' : 'Generating'} summary...`, {
        description: `Using ${modelConfig.provider}/${modelConfig.model}`,
        duration: 3000,
      });

      // Resolve explicit metadata override first; Auto detects the transcript language.
      const summaryLanguage = await resolveSummaryLanguage(
        meeting.id,
        transcriptTexts?.length ? transcriptTexts : [transcriptText],
        isCurrentRequest,
      );
      if (!isCurrentRequest()) return false;
      await waitForTemplateChange();
      if (!isCurrentRequest()) return false;

      // Process transcript and get process_id
      submitted = true;
      const start: Promise<StartResponse> = invokeTauri<StartResponse>('api_process_transcript', {
        text: transcriptText,
        model: modelConfig.provider,
        modelName: modelConfig.model,
        meetingId: meeting.id,
        chunkSize: 40000,
        overlap: 1000,
        customPrompt: customPrompt,
        templateId: templateOverride,
        summaryLanguage,
      }).finally(() => {
        if (pendingStarts.get(requestMeetingId) === start) pendingStarts.delete(requestMeetingId);
        if (startingRef.current === start) startingRef.current = null;
      });
      pendingStarts.set(requestMeetingId, start);
      startingRef.current = start;
      const { process_id } = await start;
      if (typeof process_id !== 'string' || !process_id.trim()) {
        throw new Error('Summary backend did not accept the generation request.');
      }
      backendAccepted = true;
      if (!isCurrentRequest()) return backendAccepted;
      observeRef.current(meeting.id, process_id);
      return true;
    } catch (error) {
      console.error(`Failed to ${isRegeneration ? 'regenerate' : 'generate'} summary:`, error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (!isCurrentRequest()) return backendAccepted;
      setSummaryError(errorMessage);
      setSummaryStatus('error');
      // Another view may already own the run, or its acknowledgement could
      // have been lost. Reattach to a live row before offering another start.
      if (submitted) observeRef.current(meeting.id, undefined, errorMessage);

      toast.error(`Failed to ${isRegeneration ? 'regenerate' : 'generate'} summary`, {
        description: errorMessage,
      });

      await Analytics.trackSummaryGenerationCompleted(
        modelConfig.provider,
        modelConfig.model,
        false,
        undefined,
        errorMessage
      );
      return backendAccepted;
    }
  }, [
    meeting.id,
    meeting.created_at,
    modelConfig,
    templateOverride,
  ]);

  // Helper function to fetch ALL transcripts for summary generation
  const fetchAllTranscripts = useCallback(async (meetingId: string, isCurrent: () => boolean): Promise<Transcript[]> => {
    try {
      console.log('📊 Fetching all transcripts for meeting:', meetingId);

      // First, get total count by fetching first page
      const firstPage = await invokeTauri('api_get_meeting_transcripts', {
        meetingId,
        limit: 1,
        offset: 0,
      }) as { transcripts: Transcript[]; total_count: number; has_more: boolean };

      const totalCount = firstPage.total_count;
      console.log(`📊 Total transcripts in database: ${totalCount}`);

      if (totalCount === 0 || !isCurrent()) {
        return [];
      }

      // Fetch all transcripts in one call
      const allData = await invokeTauri('api_get_meeting_transcripts', {
        meetingId,
        limit: totalCount,
        offset: 0,
      }) as { transcripts: Transcript[]; total_count: number; has_more: boolean };

      console.log(`✅ Fetched ${allData.transcripts.length} transcripts from database`);
      return allData.transcripts;
    } catch (error) {
      if (!isCurrent()) return [];
      console.error('❌ Error fetching all transcripts:', error);
      toast.error('Failed to fetch transcripts for summary generation');
      return [];
    }
  }, []);

  const buildSummaryTranscriptPayload = useCallback((allTranscripts: Transcript[]) => {
    const formatTime = (seconds: number | undefined, fallbackTimestamp: string): string => {
      if (seconds === undefined) {
        return fallbackTimestamp;
      }
      const totalSecs = Math.floor(seconds);
      const mins = Math.floor(totalSecs / 60);
      const secs = totalSecs % 60;
      return `[${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}]`;
    };

    const clean = cleanTextRef.current;
    const textOf = (t: Transcript) => (clean ? clean(t.text) || t.text : t.text);
    return {
      transcriptText: allTranscripts
        .map(t => {
          const speaker = t.speaker ? `${t.speaker}: ` : '';
          return `${formatTime(t.audio_start_time, t.timestamp)} ${speaker}${textOf(t)}`;
        })
        .join('\n'),
      transcriptTexts: allTranscripts.map(textOf),
    };
  }, []);

  // Public API: Generate summary from transcripts
  const handleGenerateSummary = useCallback(async (customPrompt: string = ''): Promise<boolean> => {
    if (!watchRef.current?.settled || pendingStarts.has(meeting.id) || activeMeetingIdRef.current !== meeting.id) return false;
    const requestMeetingId = meeting.id;
    const requestGeneration = ++summaryRequestGenerationRef.current;
    const isCurrentRequest = () =>
      mountedRef.current && activeMeetingIdRef.current === requestMeetingId &&
      summaryRequestGenerationRef.current === requestGeneration;
    if (!isCurrentRequest()) return false;

    // Check if model config is still loading
    if (isModelConfigLoading) {
      console.log('⏳ Model configuration is still loading, please wait...');
      toast.info('Loading model configuration, please wait...');
      return false;
    }

    // Flip the UI into "Generating…" immediately — before the (slow) transcript
    // fetch / model checks — so auto-summary doesn't leave the empty-state
    // "Generate summary" button up for the whole prep phase.
    watchRef.current?.dispose();
    setStatusUnavailable(false);
    setSummaryStatus('processing');
    setSummaryError(null);

    // CHANGE: Fetch ALL transcripts from database, not from pagination state
    console.log('📊 Fetching all transcripts for summary generation...');
    const allTranscripts = await fetchAllTranscripts(meeting.id, isCurrentRequest);
    if (!isCurrentRequest()) return false;

    if (!allTranscripts.length) {
      const error_msg = 'No transcripts available for summary';
      console.log(error_msg);
      setSummaryStatus('idle');
      toast.error(error_msg);
      return false;
    }

    console.log(`✅ Proceeding with ${allTranscripts.length} transcripts`);

    console.log('🚀 Starting summary generation with config:', {
      provider: modelConfig.provider,
      model: modelConfig.model,
    });

    // Check if Ollama provider has models available
    if (modelConfig.provider === 'ollama') {
      try {
        const endpoint = modelConfig.ollamaEndpoint || null;
        const models = await invokeTauri('get_ollama_models', { endpoint }) as any[];
        if (!isCurrentRequest()) return false;

        if (!models || models.length === 0) {
          const errorMessage = 'No Ollama models are installed at the configured endpoint.';
          setSummaryStatus('error');
          setSummaryError(errorMessage);
          toast.error(
            'No Ollama models found. Please download gemma3:1b from Model Settings.',
            { duration: 5000 }
          );
          onOpenModelSettings?.();
          return false;
        }

        const selectedModelAvailable = models.some((model) =>
          model?.name === modelConfig.model || model?.id === modelConfig.model
        );
        if (!modelConfig.model || !selectedModelAvailable) {
          const errorMessage = modelConfig.model
            ? `${modelConfig.model} is not installed at the configured endpoint.`
            : 'Select an installed model before generating a summary.';
          setSummaryStatus('error');
          setSummaryError(errorMessage);
          toast.error('Selected Ollama model is unavailable', {
            description: errorMessage,
            duration: 6000,
          });
          onOpenModelSettings?.();
          return false;
        }
      } catch (error) {
        if (!isCurrentRequest()) return false;
        console.error('Error checking Ollama models:', error);
        const errorMessage = error instanceof Error ? error.message : String(error);
        setSummaryStatus('error');
        setSummaryError(errorMessage);

        if (isOllamaNotInstalledError(errorMessage)) {
          // Ollama is not installed - show specific message with download link
          toast.error(
            'Ollama is not installed',
            {
              description: 'Please download and install Ollama to use local models.',
              duration: 7000,
              action: {
                label: 'Download',
                onClick: () => invokeTauri('open_external_url', { url: 'https://ollama.com/download' })
              }
            }
          );
        } else {
          // Other error - generic message
          toast.error(
            'Failed to check Ollama models. Please ensure Ollama is running and download a model from Settings.',
            { duration: 5000 }
          );
        }
        onOpenModelSettings?.();
        return false;
      }
    }

    // Check the Claude Code CLI is installed and signed in
    if (modelConfig.provider === 'claude-cli') {
      const problem = await claudeCliPreflight();
      if (!isCurrentRequest()) return false;

      if (problem) {
        setSummaryStatus('error');
        setSummaryError(problem.message);
        toast.error('Claude Code CLI is not ready', {
          description: problem.message,
          duration: 7000,
          action: problem.installed
            ? undefined
            : {
                label: 'Install',
                onClick: () =>
                  invokeTauri('open_external_url', { url: CLAUDE_CODE_INSTALL_URL }),
              },
        });
        onOpenModelSettings?.();
        return false;
      }
    }

    // Check if built-in AI provider has models available
    if (modelConfig.provider === 'builtin-ai') {
      try {
        const selectedModel = modelConfig.model;

        if (!selectedModel) {
          setSummaryStatus('idle');
          toast.error('No built-in AI model selected', {
            description: 'Please select a model in settings',
            duration: 5000,
          });
          if (onOpenModelSettings) {
            onOpenModelSettings();
          }
          return false;
        }

        // Check model readiness with filesystem refresh
        const isReady = await invokeTauri<boolean>('builtin_ai_is_model_ready', {
          modelName: selectedModel,
          refresh: true,
        });
        if (!isCurrentRequest()) return false;

        if (!isReady) {
          // Get detailed model status
          const modelInfo = await invokeTauri<BuiltInModelInfo | null>('builtin_ai_get_model_info', {
            modelName: selectedModel,
          });
          if (!isCurrentRequest()) return false;

          if (modelInfo) {
            const status = modelInfo.status;

            if (status.type === 'downloading') {
              setSummaryStatus('idle');
              toast.info('Model download in progress', {
                description: `${selectedModel} is downloading (${status.progress}%). Please wait until download completes.`,
                duration: 5000,
              });
              return false;
            }

            if (status.type === 'not_downloaded') {
              setSummaryStatus('idle');
              toast.error('Built-in AI model not downloaded', {
                description: `${selectedModel} needs to be downloaded. Please download it in model settings.`,
                duration: 7000,
              });
              if (onOpenModelSettings) {
                onOpenModelSettings();
              }
              return false;
            }

            if (status.type === 'incomplete') {
              setSummaryStatus('idle');
              toast.info('Built-in AI model download incomplete', {
                description: `${selectedModel} has a saved partial download. Resume it in model settings.`,
                duration: 7000,
              });
              onOpenModelSettings?.();
              return false;
            }

            if (status.type === 'corrupted' || status.type === 'error') {
              setSummaryStatus('idle');
              const errorDesc = status.type === 'error'
                ? status.Error || 'The model file has an error'
                : 'The model file is corrupted';
              toast.error('Built-in AI model not available', {
                description: `${errorDesc}. Please check model settings.`,
                duration: 7000,
              });
              if (onOpenModelSettings) {
                onOpenModelSettings();
              }
              return false;
            }
          }

          // Fallback if we couldn't get model info
          setSummaryStatus('idle');
          toast.error('Built-in AI model not ready', {
            description: 'Please ensure the model is downloaded in settings',
            duration: 5000,
          });
          if (onOpenModelSettings) {
            onOpenModelSettings();
          }
          return false;
        }

        // Model is ready, continue to backend call
      } catch (error) {
        if (!isCurrentRequest()) return false;
        console.error('Error validating built-in AI model:', error);
        setSummaryStatus('idle');
        toast.error('Failed to validate built-in AI model', {
          description: error instanceof Error ? error.message : String(error),
          duration: 5000,
        });
        return false;
      }
    }

    const summaryPayload = buildSummaryTranscriptPayload(allTranscripts);
    if (!isCurrentRequest()) return false;

    return processSummary({
      ...summaryPayload,
      customPrompt,
      requestGeneration,
    });
  }, [meeting.id, fetchAllTranscripts, buildSummaryTranscriptPayload, processSummary, modelConfig, isModelConfigLoading, onOpenModelSettings]);

  // Public API: Regenerate summary from the current saved transcript
  const handleRegenerateSummary = useCallback(async (customPrompt = '') => {
    if (!watchRef.current?.settled || pendingStarts.has(meeting.id) || activeMeetingIdRef.current !== meeting.id) return;
    const requestMeetingId = meeting.id;
    const requestGeneration = ++summaryRequestGenerationRef.current;
    const isCurrentRequest = () =>
      mountedRef.current && activeMeetingIdRef.current === requestMeetingId &&
      summaryRequestGenerationRef.current === requestGeneration;
    watchRef.current?.dispose();
    setStatusUnavailable(false);
    setSummaryStatus('regenerating');
    setSummaryError(null);

    const allTranscripts = await fetchAllTranscripts(meeting.id, isCurrentRequest);
    if (!isCurrentRequest()) return;

    if (!allTranscripts.length) {
      console.error('No transcripts available for regeneration');
      setSummaryStatus('idle');
      toast.error('No transcripts available for summary regeneration');
      return;
    }

    if (modelConfig.provider === 'claude-cli') {
      const problem = await claudeCliPreflight();
      if (!isCurrentRequest()) return;

      if (problem) {
        setSummaryStatus('error');
        setSummaryError(problem.message);
        toast.error('Claude Code CLI is not ready', {
          description: problem.message,
          duration: 7000,
        });
        onOpenModelSettings?.();
        return;
      }
    }

    if (modelConfig.provider === 'ollama') {
      try {
        const endpoint = modelConfig.ollamaEndpoint || null;
        const models = await invokeTauri('get_ollama_models', { endpoint }) as any[];
        if (!isCurrentRequest()) return;

        const selectedModelAvailable = models?.some((model) =>
          model?.name === modelConfig.model || model?.id === modelConfig.model
        );
        if (!modelConfig.model || !selectedModelAvailable) {
          const errorMessage = modelConfig.model
            ? `${modelConfig.model} is not installed at the configured endpoint.`
            : 'Select an installed model before regenerating a summary.';
          setSummaryStatus('error');
          setSummaryError(errorMessage);
          toast.error('Selected Ollama model is unavailable', {
            description: errorMessage,
            duration: 6000,
          });
          onOpenModelSettings?.();
          return;
        }
      } catch (error) {
        if (!isCurrentRequest()) return;
        const errorMessage = error instanceof Error ? error.message : String(error);
        setSummaryStatus('error');
        setSummaryError(errorMessage);
        toast.error('Failed to check Ollama models', {
          description: errorMessage,
          duration: 5000,
        });
        return;
      }
    }

    await processSummary({
      ...buildSummaryTranscriptPayload(allTranscripts),
      customPrompt,
      isRegeneration: true,
      requestGeneration,
    });
  }, [meeting.id, fetchAllTranscripts, buildSummaryTranscriptPayload, processSummary, modelConfig, onOpenModelSettings]);

  // Public API: Stop ongoing summary generation
  const handleStopGeneration = useCallback(async () => {
    const meetingId = meeting.id;
    if (!mountedRef.current || activeMeetingIdRef.current !== meetingId) return;
    const generation = summaryRequestGenerationRef.current;
    const starting = startingRef.current;
    let processId = activeProcessIdRef.current;
    if (!processId && !starting) {
      // Still fetching transcripts / preflighting. Invalidate this attempt
      // without sending a meeting-wide Stop to an unrelated native job.
      summaryRequestGenerationRef.current++;
      setSummaryStatus('idle');
      setSummaryError(null);
      return;
    }
    // The start IPC can already have spawned work before its reply arrives.
    // Honor Stop for that exact ID even if this view unmounts in the meantime.
    if (starting) {
      try {
        processId = (await starting).process_id;
      } catch {
        return; // The start handler reports the setup failure.
      }
    }
    if (!processId) return;
    const isCurrent = () => mountedRef.current && activeMeetingIdRef.current === meetingId &&
      summaryRequestGenerationRef.current === generation && activeProcessIdRef.current === processId;
    try {
      await invokeTauri<boolean>('api_cancel_summary', { meetingId, processId });
    } catch {
      if (isCurrent()) toast.error('Could not cancel the summary. Check its status and retry Stop.');
    }
    // Both accepted and too-late Stop replies need the committed outcome.
    if (isCurrent()) void watchRef.current?.refresh();
  }, [meeting.id]);

  return {
    summaryStatus,
    summaryError,
    userEdited,
    actionSource: summaryStatus === 'completed' && !userEdited ? actionSource : null,
    setUserEdited,
    statusUnavailable,
    retryStatus: () => void watchRef.current?.refresh(),
    handleGenerateSummary,
    handleRegenerateSummary,
    handleStopGeneration,
    getSummaryStatusMessage,
  };
}
