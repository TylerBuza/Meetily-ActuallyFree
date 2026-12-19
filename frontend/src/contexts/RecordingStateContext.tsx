'use client';

import React, { createContext, useContext, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { recordingService, type InitialMutes } from '@/services/recordingService';

/**
 * Recording state synchronized with backend
 * This context provides a single source of truth for recording state
 * that automatically syncs with the Rust backend, solving:
 * 1. Page refresh desync (backend recording but UI shows stopped)
 * 2. Pause state visibility across components
 * 3. Comprehensive state for future features (reconnection, etc.)
 */

// Recording lifecycle status enum
export enum RecordingStatus {
  IDLE = 'idle',                          // Not recording
  STARTING = 'starting',                  // Initiating recording
  RECORDING = 'recording',                // Active recording
  STOPPING = 'stopping',                  // Stop initiated, waiting for backend
  PROCESSING_TRANSCRIPTS = 'processing',  // Transcription completion wait
  SAVING = 'saving',                      // Saving to database
  COMPLETED = 'completed',                // Successfully saved
  ERROR = 'error'                         // Error occurred
}

interface RecordingState {
  recordingId: string | null;    // Recovery key, including after a missed Start event
  isRecording: boolean;           // Is a recording session active
  isPaused: boolean;              // Is the recording paused
  isMicrophoneMuted: boolean;     // Is only the microphone silenced
  isSystemAudioMuted: boolean;    // Is only system audio silenced
  isActive: boolean;              // Is actively recording (recording && !paused)
  recordingDuration: number | null;  // Total duration including pauses
  activeDuration: number | null;     // Active recording time (excluding pauses)

  // NEW: Lifecycle status
  status: RecordingStatus;
  statusMessage?: string;  // Optional message for current status
}

interface StartAttempt {
  isCurrent: () => boolean;
  release: () => void;
  /** Installed just before dispatch, when leaving the page can no longer cancel Start. */
  onStarted?: () => void;
  confirmStarted: (mutes: InitialMutes) => void;
}

interface RecordingStateContextType extends RecordingState {
  setStatus: (status: RecordingStatus, message?: string) => void;
  canStart: boolean;
  canRecoverTranscripts: boolean;
  claimStart: () => StartAttempt | null;
  cancelPreflight: () => void;

  // Computed helpers (derived from status)
  isStopping: boolean;
  isProcessing: boolean;
  isSaving: boolean;
}

const RecordingStateContext = createContext<RecordingStateContextType | null>(null);

export const useRecordingState = () => {
  const context = useContext(RecordingStateContext);
  if (!context) {
    throw new Error('useRecordingState must be used within a RecordingStateProvider');
  }
  return context;
};

export function RecordingStateProvider({ children, startAllowed, recoveryAllowed }: {
  children: React.ReactNode;
  startAllowed: boolean;
  recoveryAllowed: boolean;
}) {
  const [state, setState] = useState<RecordingState>({
    recordingId: null,
    isRecording: false,
    isPaused: false,
    isMicrophoneMuted: false,
    isSystemAudioMuted: false,
    isActive: false,
    recordingDuration: null,
    activeDuration: null,
    status: RecordingStatus.IDLE,  // NEW: Initialize with IDLE status
    statusMessage: undefined,       // NEW: No message initially
  });

  const pollingIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const activeRecordingId = useRef<string | null>(null);
  const lastStoppedId = useRef<string | null>(null);
  // A mount read or poll can resolve after a newer lifecycle or source event.
  const eventRevision = useRef(0);
  // Native capture can be off during preflight and the Stop/save handoff.
  // Both operations wait for idle; only Start needs the device snapshot.
  const idle = !state.isRecording && !state.isPaused && !state.isActive &&
    (state.status === RecordingStatus.IDLE || state.status === RecordingStatus.ERROR);
  const canStart = startAllowed && idle;
  const canRecoverTranscripts = recoveryAllowed && idle;
  const startOwner = useRef<StartAttempt | null>(null);

  // NEW: Status setter with logging
  const setStatus = useCallback((status: RecordingStatus, message?: string) => {
    console.log(`[RecordingState] Status: ${state.status} → ${status}`, message || '');

    setState(prev => ({
      ...prev,
      status,
      statusMessage: message,
    }));
  }, [state.status, state.isRecording, state.isPaused]);

  /**
   * Sync recording state with backend
   * Called on mount (fixes refresh desync) and periodically while recording
   */
  const syncWithBackend = useCallback(async (onRecovery?: () => void) => {
    try {
      const revision = eventRevision.current;
      const backendState = await recordingService.getRecordingState();
      if (revision !== eventRevision.current) return;
      if (backendState.is_recording && backendState.recording_id) {
        activeRecordingId.current = backendState.recording_id;
      }

      // Reloading a window doesn't stop native capture. A mount read can
      // discover that session while the page is still preparing a new one.
      const recovered = onRecovery && backendState.is_recording && !startOwner.current?.onStarted;
      if (recovered) {
        startOwner.current = null;
        onRecovery();
      }
      setState(prev => ({
        ...prev,
        ...(recovered && { status: RecordingStatus.RECORDING, statusMessage: undefined }),
        // Stop takes the manager before draining ASR. Its last turns still
        // belong to the same recording until the stopped event.
        recordingId: backendState.is_recording ? backendState.recording_id ?? prev.recordingId : null,
        isRecording: backendState.is_recording,
        isPaused: backendState.is_paused,
        isMicrophoneMuted: backendState.is_microphone_muted,
        isSystemAudioMuted: backendState.is_system_audio_muted,
        isActive: backendState.is_active,
        recordingDuration: backendState.recording_duration,
        activeDuration: backendState.active_duration,
      }));

      console.log('[RecordingStateContext] Synced with backend:', backendState);
    } catch (error) {
      console.error('[RecordingStateContext] Failed to sync with backend:', error);
      // Don't update state on error - keep current state
    }
  }, []);

  /**
   * Start polling backend state (called when recording starts)
   */
  const startPolling = useCallback(() => {
    console.log('[RecordingStateContext] Starting state polling (500ms interval)');
    pollingIntervalRef.current = setInterval(() => void syncWithBackend(), 500);
  }, [syncWithBackend]);

  /**
   * Stop polling backend state (called when recording stops)
   */
  const stopPolling = () => {
    if (pollingIntervalRef.current !== null) {
      console.log('[RecordingStateContext] Stopping state polling');
      clearInterval(pollingIntervalRef.current);
      pollingIntervalRef.current = null;
    }
  };

  // Native Start also awaits a notification. Commit the live session on the
  // event, or on command success if Rust could not deliver that event.
  const recordingStarted = useCallback((mutes: InitialMutes, recordingId?: string | null) => {
    if (recordingId && recordingId === lastStoppedId.current) return;
    // Each live session owns one poll until Stop. A second acknowledgement
    // (e.g. the event following the command reply) carries *initial* mutes.
    if (pollingIntervalRef.current !== null) {
      if (recordingId && !activeRecordingId.current) {
        activeRecordingId.current = recordingId;
        setState(prev => ({ ...prev, recordingId }));
      }
      return;
    }
    activeRecordingId.current = recordingId ?? null;
    const owner = startOwner.current;
    startOwner.current = null;
    eventRevision.current++;
    try {
      sessionStorage.setItem('recording_started_at', String(Date.now()));
    } catch { /* duration is also available from the native state */ }
    setState(prev => ({
      ...prev,
      recordingId: recordingId ?? null,
      isRecording: true,
      isPaused: false,
      isMicrophoneMuted: mutes.microphone,
      isSystemAudioMuted: mutes.system,
      isActive: true,
      status: RecordingStatus.RECORDING,
      statusMessage: undefined,
    }));
    startPolling();
    owner?.onStarted?.();
  }, [startPolling]);

  // A click and a launch event can both arrive before React renders STARTING.
  // Only that attempt can confirm or release its claim, even across a Stop
  // and retry while the first native command reply is still outstanding.
  const claimStart = useCallback(() => {
    if (!canStart || startOwner.current) return null;
    const attempt: StartAttempt = {
      isCurrent: () => startOwner.current === attempt,
      release: () => { if (attempt.isCurrent()) startOwner.current = null; },
      confirmStarted: mutes => { if (attempt.isCurrent()) recordingStarted(mutes); },
    };
    startOwner.current = attempt;
    return attempt;
  }, [canStart, recordingStarted]);

  const cancelPreflight = useCallback(() => {
    const attempt = startOwner.current;
    if (!attempt || attempt.onStarted) return;
    attempt.release();
    setState(prev => ({ ...prev, status: RecordingStatus.IDLE, statusMessage: undefined }));
  }, []);

  /**
   * Set up event listeners for backend state changes
   */
  useEffect(() => {
    console.log('[RecordingStateContext] Setting up event listeners');
    const unsubscribers: (() => void)[] = [];

    const setupListeners = async () => {
      try {
        // Recording started
        const unlistenStarted = await recordingService.onRecordingStarted(payload => recordingStarted({
          microphone: payload.is_microphone_muted,
          system: payload.is_system_audio_muted,
        }, payload.recording_id));
        unsubscribers.push(unlistenStarted);

        // Recording stopped
        const unlistenStopped = await recordingService.onRecordingStopped((payload) => {
          if (payload.recording_id && (payload.recording_id === lastStoppedId.current ||
              (activeRecordingId.current && payload.recording_id !== activeRecordingId.current))) return;
          lastStoppedId.current = payload.recording_id ?? activeRecordingId.current;
          activeRecordingId.current = null;
          eventRevision.current++;
          startOwner.current = null;
          console.log('[RecordingStateContext] Recording stopped event:', payload);
          setState(prev => {
            // Set status to STOPPING if not already in stop flow
            // This ensures smooth UI transition for tray/keyboard stops
            const newStatus = [
              RecordingStatus.STOPPING,
              RecordingStatus.PROCESSING_TRANSCRIPTS,
              RecordingStatus.SAVING
            ].includes(prev.status)
              ? prev.status  // Already in stop flow
              : RecordingStatus.STOPPING;  // New stop, transition smoothly

            return {
              ...prev,
              status: newStatus,
              statusMessage: newStatus === RecordingStatus.STOPPING ? 'Stopping recording...' : prev.statusMessage,
              recordingId: null,
              isRecording: false,
              isPaused: false,
              isMicrophoneMuted: false,
              isSystemAudioMuted: false,
              isActive: false,
              recordingDuration: null,
              activeDuration: null,
            };
          });
          stopPolling();
        });
        unsubscribers.push(unlistenStopped);

        // Recording paused
        const unlistenPaused = await recordingService.onRecordingPaused(() => {
          eventRevision.current++;
          console.log('[RecordingStateContext] Recording paused event');
          setState(prev => ({
            ...prev,
            isPaused: true,
            isActive: false,
          }));
        });
        unsubscribers.push(unlistenPaused);

        // Recording resumed
        const unlistenResumed = await recordingService.onRecordingResumed(() => {
          eventRevision.current++;
          console.log('[RecordingStateContext] Recording resumed event');
          setState(prev => ({
            ...prev,
            isPaused: false,
            isActive: true,
          }));
        });
        unsubscribers.push(unlistenResumed);

        const unlistenMicrophoneMute = await recordingService.onMicrophoneMuteChanged(({ muted }) => {
          eventRevision.current++;
          console.log('[RecordingStateContext] Microphone mute changed:', muted);
          setState(prev => ({
            ...prev,
            isMicrophoneMuted: muted,
          }));
        });
        unsubscribers.push(unlistenMicrophoneMute);

        const unlistenSystemAudioMute = await recordingService.onSystemAudioMuteChanged(({ muted }) => {
          eventRevision.current++;
          console.log('[RecordingStateContext] System audio mute changed:', muted);
          setState(prev => ({
            ...prev,
            isSystemAudioMuted: muted,
          }));
        });
        unsubscribers.push(unlistenSystemAudioMute);

        console.log('[RecordingStateContext] Event listeners set up successfully');
      } catch (error) {
        console.error('[RecordingStateContext] Failed to set up event listeners:', error);
      }
    };

    setupListeners();

    return () => {
      console.log('[RecordingStateContext] Cleaning up event listeners');
      eventRevision.current++;
      startOwner.current = null;
      unsubscribers.forEach(unsub => unsub());
      stopPolling();
    };
  }, [recordingStarted]);

  /**
   * Initial sync on mount - CRITICAL for fixing refresh desync bug
   * If backend is recording but UI state is false, this will correct it
   */
  useEffect(() => {
    console.log('[RecordingStateContext] Initial mount - syncing with backend');
    void syncWithBackend(startPolling);
  }, [syncWithBackend, startPolling]);

  // NEW: Computed helpers from status
  const contextValue = useMemo(() => ({
    ...state,
    setStatus,
    canStart,
    canRecoverTranscripts,
    claimStart,
    cancelPreflight,
    isStopping: state.status === RecordingStatus.STOPPING,
    isProcessing: state.status === RecordingStatus.PROCESSING_TRANSCRIPTS,
    isSaving: state.status === RecordingStatus.SAVING,
  }), [state, setStatus, canStart, canRecoverTranscripts, claimStart, cancelPreflight]);

  return (
    <RecordingStateContext.Provider value={contextValue}>
      {children}
    </RecordingStateContext.Provider>
  );
}
