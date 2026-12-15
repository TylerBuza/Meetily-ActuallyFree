import { useState, useEffect, useCallback, useRef } from 'react';
import { transcriptionRuntimeMessage } from '@/lib/transcription-runtime';
import { invoke } from '@tauri-apps/api/core';
import { useTranscripts } from '@/contexts/TranscriptContext';
import { useSidebar } from '@/components/Sidebar/SidebarProvider';
import { useConfig } from '@/contexts/ConfigContext';
import { useRecordingState, RecordingStatus } from '@/contexts/RecordingStateContext';
import { recordingService, type InitialMutes } from '@/services/recordingService';
import { configService } from '@/services/configService';
import { readPendingGroup } from '@/lib/groups';
import { automaticTitle, beginLiveSession } from '@/lib/live-session';
import { AUTO_START_KEY, START_RECORDING_EVENT, takeTrayStart } from '@/lib/recording-launch';
import { beginAutomatedRecording, endAutomatedRecording, takeAutomatedStart } from '@/lib/meeting-automation';
import Analytics from '@/lib/analytics';
import { showRecordingNotification } from '@/lib/recordingNotification';
import { toast } from 'sonner';
import { describeStartError } from '@/lib/recording-start-errors';
import { waitForAppAudioChoice } from '@/hooks/useAppAudio';

interface UseRecordingStartReturn {
  handleRecordingStart: () => Promise<void>;
  isAutoStarting: boolean;
  idleMutes: InitialMutes;
  toggleIdleMute: (source: keyof InitialMutes) => void;
}

const UNMUTED: InitialMutes = { microphone: false, system: false };

type StartSource = 'home_page' | 'sidebar_auto' | 'sidebar_direct' | 'tray';

/**
 * Starts recordings, from the record button, from the sidebar or a group
 * (auto-start after navigating here), and from the tray or a detected
 * meeting (the `start-recording-from-sidebar` event).
 *
 * The meeting gets its automatic title here: the group's name and date when
 * one is chosen, otherwise the day and time slot.
 */
export function useRecordingStart(
  isRecording: boolean,
  setIsRecording: (value: boolean) => void,
  showModal?: (name: 'modelSelector', message?: string) => void
): UseRecordingStartReturn {
  const [isAutoStarting, setIsAutoStarting] = useState(false);
  const starting = useRef(false);
  const runtimeErrorRef = useRef<string | null>(null);

  const { clearTranscripts, setMeetingTitle } = useTranscripts();
  const { setIsMeetingActive, meetings } = useSidebar();
  const { selectedDevices, ensureLanguageReady } = useConfig();
  const { setStatus, status, isRecording: live } = useRecordingState();

  // All launch routes use this recorder's choices. Keep them for a failed
  // attempt; once native capture starts, live mute state belongs to Rust.
  const [idleMutes, setIdleMutes] = useState(UNMUTED);
  const toggleIdleMute = (source: keyof InitialMutes) => {
    setIdleMutes(current => ({ ...current, [source]: !current[source] }));
  };
  useEffect(() => {
    if (live) setIdleMutes(UNMUTED);
  }, [live]);

  const markRecordingStarted = useCallback((requestedAt: number) => {
    try {
      sessionStorage.setItem('recording_started_at', String(Date.now()));
      sessionStorage.setItem('recording_start_fallback_at', String(requestedAt));
    } catch {
      /* ignore */
    }
  }, []);

  // Cold auto-start can precede ConfigProvider hydration. Read the persisted
  // provider like the native start path, in parallel with the runtime check.
  const prefetchSttModel = useCallback(async (): Promise<boolean> => {
    runtimeErrorRef.current = null;
    let transcriptModelConfig;
    try {
      [transcriptModelConfig] = await Promise.all([
        configService.getTranscriptConfig(),
        invoke('check_transcription_runtime'),
      ]);
    } catch (error) {
      const message = transcriptionRuntimeMessage(error) || 'Could not check transcription settings or runtime. Try starting again.';
      runtimeErrorRef.current = message;
      toast.error('Speech recognition unavailable', { description: message });
      return false;
    }
    const provider = (transcriptModelConfig?.provider || 'parakeet').toLowerCase();
    const preferParakeet = provider === 'parakeet' || provider.includes('parakeet');

    try {
      if (preferParakeet) {
        await invoke('parakeet_init');
        const hasModels = await invoke<boolean>('parakeet_has_available_models');
        if (!hasModels) return false;
        const alreadyLoaded = await invoke<boolean>('parakeet_is_model_loaded');
        if (!alreadyLoaded) {
          const models = await invoke<any[]>('parakeet_get_available_models');
          const configured = transcriptModelConfig?.model;
          const ready =
            (configured && models.find((m: any) => m?.name === configured)) ||
            models.find(
              (m: any) =>
                m?.status === 'Available' ||
                (typeof m?.status === 'object' && m.status && 'Available' in m.status),
            ) ||
            models[0];
          if (ready?.name) {
            await invoke('parakeet_load_model', { modelName: ready.name });
          }
        }
        return true;
      }

      // Whisper path (only if user explicitly chose localWhisper)
      try {
        await ensureLanguageReady();
      } catch {
        runtimeErrorRef.current = 'Could not apply the transcription language. Check Settings → Transcription and try again.';
        toast.error('Whisper language unavailable', { description: runtimeErrorRef.current });
        return false;
      }
      await invoke('whisper_init');
      const hasModels = await invoke<boolean>('whisper_has_available_models');
      if (!hasModels) return false;
      const alreadyLoaded = await invoke<boolean>('whisper_is_model_loaded');
      if (!alreadyLoaded) {
        const modelName = transcriptModelConfig?.model || 'large-v3';
        await invoke('whisper_load_model', { modelName });
      }
      return true;
    } catch (error) {
      console.error('Failed to prefetch STT model:', error);
      return false;
    }
  }, [ensureLanguageReady]);

  // Check if any model is currently downloading
  const checkIfModelDownloading = useCallback(async (): Promise<boolean> => {
    try {
      const models = await invoke<any[]>('parakeet_get_available_models');
      return models.some(m =>
        m.status && (
          typeof m.status === 'object'
            ? 'Downloading' in m.status
            : m.status === 'Downloading'
        )
      );
    } catch (error) {
      console.error('Failed to check model download status:', error);
      return false;
    }
  }, []);

  /** Says why recording can't start yet, and offers the model setup when that's the reason. */
  const reportModelNotReady = useCallback(async (source: StartSource) => {
    if (runtimeErrorRef.current) {
      setStatus(RecordingStatus.ERROR, runtimeErrorRef.current);
      return;
    }
    if (await checkIfModelDownloading()) {
      toast.info('Model download in progress', {
        description: 'Recording can start once the transcription model finishes downloading.',
        duration: 5000,
      });
      Analytics.trackButtonClick('start_recording_blocked_downloading', source);
    } else {
      toast.error('Transcription model not ready', {
        description: 'Download a transcription model (Parakeet is best for live) before recording.',
        duration: 5000,
      });
      showModal?.('modelSelector', 'Transcription model setup required');
      Analytics.trackButtonClick('start_recording_blocked_missing', source);
    }
    setStatus(RecordingStatus.IDLE);
  }, [checkIfModelDownloading, setStatus, showModal]);

  /** The one start sequence. Returns false when recording did not start. */
  const startRecording = useCallback(async (source: StartSource): Promise<boolean> => {
    // A detected call asked for this start (Labs meeting automation). A start
    // from the record button is the user's own and is never stopped for them.
    const automated = takeAutomatedStart();
    // Claim the attempt synchronously: a tray event and a click can arrive
    // before React commits STARTING, including while stopping the idle meter.
    if (starting.current || live || isRecording ||
        (status !== RecordingStatus.IDLE && status !== RecordingStatus.ERROR)) return false;
    starting.current = true;
    if (source !== 'home_page') setIsAutoStarting(true);
    const call = source === 'home_page' || source === 'tray' ? null : automated;

    try {
      setStatus(RecordingStatus.STARTING, 'Preparing transcription model…');
      await invoke('stop_audio_level_monitoring').catch(() => undefined);
      if (!await prefetchSttModel()) {
        await reportModelNotReady(source);
        return false;
      }
      await waitForAppAudioChoice();
      const startedAt = Date.now();
      const group = readPendingGroup();
      const title = automaticTitle(new Date(startedAt), group?.name, meetings.map((meeting) => meeting.title));
      setMeetingTitle(title);
      setStatus(RecordingStatus.STARTING, 'Starting audio capture…');

      await recordingService.startRecordingWithDevices(
        selectedDevices?.micDevice ?? null,
        selectedDevices?.systemDevice ?? null,
        title,
        idleMutes
      );

      // RECORDING status itself arrives from Rust via RecordingStateContext.
      beginLiveSession(title, startedAt);
      setIsRecording(true);
      clearTranscripts();
      setIsMeetingActive(true);
      markRecordingStarted(startedAt);
      Analytics.trackButtonClick('start_recording', source);
      if (call) {
        beginAutomatedRecording(call);
        toast(`Recording your ${call.app} call`, {
          description: 'Meeting automation started it, and stops and saves it when the call ends.',
          duration: 10000,
          action: { label: "Don't stop it", onClick: () => endAutomatedRecording() },
        });
      }
      await showRecordingNotification();
      return true;
    } catch (error) {
      console.error('Failed to start recording:', error);
      setIsRecording(false);
      const runtimeMessage = transcriptionRuntimeMessage(error);
      if (runtimeMessage) {
        setStatus(RecordingStatus.ERROR, runtimeMessage);
        toast.error('Speech recognition unavailable', { description: runtimeMessage });
        return false;
      }
      setStatus(RecordingStatus.ERROR, error instanceof Error ? error.message : 'Failed to start recording');
      const { title, message } = describeStartError(error);
      toast.error(title, { description: message, duration: 8000 });
      Analytics.trackButtonClick('start_recording_error', source);
      return false;
    } finally {
      starting.current = false;
      setIsAutoStarting(false);
    }
  }, [
    isRecording,
    live,
    status,
    prefetchSttModel,
    reportModelNotReady,
    meetings,
    setMeetingTitle,
    setStatus,
    selectedDevices,
    idleMutes,
    setIsRecording,
    clearTranscripts,
    setIsMeetingActive,
    markRecordingStarted,
  ]);

  // Record button on this page.
  const handleRecordingStart = useCallback(async () => {
    await startRecording('home_page');
  }, [startRecording]);

  // Consume each request once, even when the recorder is already busy.
  useEffect(() => {
    const tray = takeTrayStart();
    let shouldAutoStart = false;
    try {
      shouldAutoStart = sessionStorage.getItem(AUTO_START_KEY) === 'true';
      if (shouldAutoStart) sessionStorage.removeItem(AUTO_START_KEY);
    } catch {
      shouldAutoStart = false;
    }
    if (tray || shouldAutoStart) void startRecording(tray ? 'tray' : 'sidebar_auto');
  }, [startRecording]);

  // Tray, detected meetings, and start buttons elsewhere on this page.
  useEffect(() => {
    const handleDirectStart = () => {
      void startRecording(takeTrayStart() ? 'tray' : 'sidebar_direct');
    };
    window.addEventListener(START_RECORDING_EVENT, handleDirectStart);
    return () => window.removeEventListener(START_RECORDING_EVENT, handleDirectStart);
  }, [startRecording]);

  return {
    handleRecordingStart,
    isAutoStarting,
    idleMutes,
    toggleIdleMute,
  };
}
