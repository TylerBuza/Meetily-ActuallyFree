import { useState, useEffect, useCallback } from 'react';
import { transcriptionRuntimeMessage } from '@/lib/transcription-runtime';
import { invoke } from '@tauri-apps/api/core';
import { useTranscripts } from '@/contexts/TranscriptContext';
import { useSidebar } from '@/components/Sidebar/SidebarProvider';
import { useConfig } from '@/contexts/ConfigContext';
import { useRecordingState, RecordingStatus } from '@/contexts/RecordingStateContext';
import { recordingService, type InitialMutes } from '@/services/recordingService';
import { configService } from '@/services/configService';
import { readPendingGroup, writePendingGroup } from '@/lib/groups';
import { automaticTitle, beginLiveSession } from '@/lib/live-session';
import { launchIsCurrent, START_RECORDING_EVENT, takeRecordingLaunch, type RecordingLaunch } from '@/lib/recording-launch';
import { beginAutomatedRecording, endAutomatedRecording } from '@/lib/meeting-automation';
import Analytics from '@/lib/analytics';
import { showRecordingNotification } from '@/lib/recordingNotification';
import { toast } from 'sonner';
import { describeStartError } from '@/lib/recording-start-errors';
import { waitForAppAudioChoice } from '@/hooks/useAppAudio';

interface UseRecordingStartReturn {
  handleRecordingStart: () => Promise<void>;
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
  showModal?: (name: 'modelSelector', message?: string) => void
): UseRecordingStartReturn {
  const { clearTranscripts, setMeetingTitle } = useTranscripts();
  const { setIsMeetingActive, meetings } = useSidebar();
  const { selectedDevices, ensureLanguageReady } = useConfig();
  const { setStatus, claimStart, cancelPreflight, isRecording: live } = useRecordingState();
  useEffect(() => cancelPreflight, [cancelPreflight]);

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
      sessionStorage.setItem('recording_start_fallback_at', String(requestedAt));
    } catch {
      /* ignore */
    }
  }, []);

  // Cold auto-start can precede ConfigProvider hydration. Read the persisted
  // provider like the native start path, in parallel with the runtime check.
  const prefetchSttModel = useCallback(async (isCurrent: () => boolean) => {
    let transcriptModelConfig;
    try {
      [transcriptModelConfig] = await Promise.all([
        configService.getTranscriptConfig(),
        invoke('check_transcription_runtime'),
      ]);
    } catch (error) {
      const message = transcriptionRuntimeMessage(error) || 'Could not check transcription settings or runtime. Try starting again.';
      return { title: 'Speech recognition unavailable', message };
    }
    if (!isCurrent()) return false;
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
          if (ready?.name && isCurrent()) {
            await invoke('parakeet_load_model', { modelName: ready.name });
          }
        }
        return true;
      }

      // Whisper path (only if user explicitly chose localWhisper)
      try {
        await ensureLanguageReady();
      } catch {
        return {
          title: 'Whisper language unavailable',
          message: 'Could not apply the transcription language. Check Settings → Transcription and try again.',
        };
      }
      if (!isCurrent()) return false;
      await invoke('whisper_init');
      const hasModels = await invoke<boolean>('whisper_has_available_models');
      if (!hasModels) return false;
      const alreadyLoaded = await invoke<boolean>('whisper_is_model_loaded');
      if (!alreadyLoaded && isCurrent()) {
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
  const reportModelNotReady = useCallback(async (source: StartSource, isCurrent: () => boolean) => {
    const downloading = await checkIfModelDownloading();
    if (!isCurrent()) return;
    if (downloading) {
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
  const startRecording = useCallback(async (request?: RecordingLaunch): Promise<boolean> => {
    const attempt = claimStart();
    if (!attempt) return false;
    const source: StartSource = !request ? 'home_page' : 'tray' in request ? 'tray'
      : request.token ? 'sidebar_auto' : 'sidebar_direct';
    const automation = request && 'call' in request ? request : null;
    const preparing = () => {
      if (!attempt.isCurrent()) return false;
      if (!request || launchIsCurrent(request)) return true;
      cancelPreflight();
      return false;
    };
    try {
      if (request && 'group' in request && request.group !== undefined) writePendingGroup(request.group);
      setStatus(RecordingStatus.STARTING, 'Preparing transcription model…');
      await invoke('stop_audio_level_monitoring').catch(() => undefined);
      if (!preparing()) return false;
      const ready = await prefetchSttModel(preparing);
      if (!preparing()) return false;
      if (typeof ready === 'object') {
        setStatus(RecordingStatus.ERROR, ready.message);
        toast.error(ready.title, { description: ready.message });
        return false;
      }
      if (!ready) {
        await reportModelNotReady(source, preparing);
        return false;
      }
      await waitForAppAudioChoice();
      if (!preparing()) return false;
      const startedAt = Date.now();
      const group = readPendingGroup();
      const title = automaticTitle(new Date(startedAt), group?.name, meetings.map((meeting) => meeting.title));
      setMeetingTitle(title);
      setStatus(RecordingStatus.STARTING, 'Starting audio capture…');

      // The provider owns this callback until native success or Stop, even if
      // the user navigates away before the command returns.
      attempt.onStarted = () => {
        beginLiveSession(title, startedAt);
        clearTranscripts();
        setIsMeetingActive(true);
        markRecordingStarted(startedAt);
        Analytics.trackButtonClick('start_recording', source);
        if (automation && !automation.signal.aborted) {
          const { call } = automation;
          beginAutomatedRecording(call);
          toast(`Recording your ${call.app} call`, {
            description: 'Meeting automation started it, and stops and saves it when the call ends.',
            duration: 10000,
            action: { label: "Don't stop it", onClick: () => endAutomatedRecording() },
          });
        } else {
          // After native dispatch we can no longer withdraw Start. A late
          // success must not re-arm automatic Stop after the user opted out.
          endAutomatedRecording();
          if (automation) {
            toast('Recording started after meeting automation was cancelled', {
              description: 'Use Stop to finish this recording manually.',
              duration: Infinity,
            });
          }
        }
        void showRecordingNotification();
      };
      await recordingService.startRecordingWithDevices(
        selectedDevices?.micDevice ?? null,
        selectedDevices?.systemDevice ?? null,
        title,
        idleMutes
      );
      attempt.confirmStarted(idleMutes);
      return true;
    } catch (error) {
      if (!attempt.isCurrent()) return false;
      console.error('Failed to start recording:', error);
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
      attempt.release();
    }
  }, [
    claimStart,
    cancelPreflight,
    prefetchSttModel,
    reportModelNotReady,
    meetings,
    setMeetingTitle,
    setStatus,
    selectedDevices,
    idleMutes,
    clearTranscripts,
    setIsMeetingActive,
    markRecordingStarted,
  ]);

  // Record button on this page.
  const handleRecordingStart = useCallback(async () => {
    await startRecording();
  }, [startRecording]);

  // A wakeup and mounting on the destination can coincide. Both must claim
  // the same single-use request; an event on its own never starts capture.
  useEffect(() => {
    let disposed = false;
    const receive = () => {
      if (disposed) return;
      const request = takeRecordingLaunch();
      if (request) void startRecording(request);
    };
    window.addEventListener(START_RECORDING_EVENT, receive);
    // StrictMode may dispose the first mount before it owns preparation.
    queueMicrotask(receive);
    return () => {
      disposed = true;
      window.removeEventListener(START_RECORDING_EVENT, receive);
    };
  }, [startRecording]);

  return {
    handleRecordingStart,
    idleMutes,
    toggleIdleMute,
  };
}
