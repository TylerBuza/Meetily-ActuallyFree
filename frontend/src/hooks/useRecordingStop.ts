import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { toast } from 'sonner';
import { useTranscripts } from '@/contexts/TranscriptContext';
import { useSidebar } from '@/components/Sidebar/SidebarProvider';
import { useRecordingState, RecordingStatus } from '@/contexts/RecordingStateContext';
import { storageService } from '@/services/storageService';
import { transcriptService } from '@/services/transcriptService';
import Analytics from '@/lib/analytics';
import type { Transcript } from '@/types';
import {
  applyPinnedSummaryLanguageToMeeting,
  detectAndCacheSummaryLanguage,
} from '@/lib/summary-language-preferences';
import { endLiveSession, finalLiveTitle, readLiveNotes, type LiveNotes } from '@/lib/live-session';
import { announceChange, onWorkspaceChange } from '@/lib/workspace-api';
import { endAutomatedRecording } from '@/lib/meeting-automation';

type SummaryStatus = 'idle' | 'processing' | 'summarizing' | 'regenerating' | 'completed' | 'error';

interface UseRecordingStopReturn {
  handleRecordingStop: (callApi: boolean) => Promise<void>;
  isStopping: boolean;
  isProcessingTranscript: boolean;
  isSavingTranscript: boolean;
  summaryStatus: SummaryStatus;
  setIsStopping: (value: boolean) => void;
}

// Store IPC isn't cancellable. Serialize its read/modify/write cycle and keep
// only one waiting snapshot if it stalls, never a chain of pending promises.
function stopAnalyticsQueue() {
  let running = false;
  let waiting: (() => Promise<void>) | undefined;
  return async function enqueue(task: () => Promise<void>) {
    if (running) {
      waiting ??= task;
      return;
    }
    running = true;
    for (;;) {
      try {
        await task();
      } catch (error) {
        console.warn('Failed to track recording analytics:', error);
      }
      if (!waiting) break;
      task = waiting;
      waiting = undefined;
    }
    running = false;
  };
}

const trackCompletion = stopAnalyticsQueue();
const trackInteraction = stopAnalyticsQueue();

// Only scalar metrics cross the async boundary, never the live transcript ref
// or a callback that can change recording/UI state.
function recordCompletion(meetingId: string, transcripts: Transcript[]) {
  const last = transcripts[transcripts.length - 1];
  const duration = transcripts[0]?.audio_start_time !== undefined
    ? last.audio_end_time || last.audio_start_time || 0 : 0;
  const words = transcripts.reduce((sum, t) => sum + t.text.split(/\s+/).length, 0);
  const metrics = {
    duration_seconds: duration,
    transcript_segments: transcripts.length,
    transcript_word_count: words,
    words_per_minute: duration > 0 ? words / (duration / 60) : 0,
  };
  void trackCompletion(async () => {
    const meetingsToday = await Analytics.getMeetingsCountToday();
    await Analytics.trackMeetingCompleted(meetingId, { ...metrics, meetings_today: meetingsToday });
    await Analytics.updateMeetingCount();

    const { Store } = await import('@tauri-apps/plugin-store');
    const store = await Store.load('analytics.json');
    if (await store.get<number>('total_meetings') === 1) {
      const daysSinceInstall = await Analytics.calculateDaysSince('first_launch_date');
      await Analytics.track('user_activated', {
        meetings_count: '1',
        days_since_install: daysSinceInstall?.toString() || 'null',
        first_meeting_duration_seconds: duration.toString(),
      });
    }
  });
}

// A failed initial insert must never retry over a possibly edited meeting.
// The live panel closes at Stop, so offer the original snapshot here, even
// if another recording has since taken ownership of the local draft slot.
function offerCallNotes(notes: LiveNotes, meetingId?: string) {
  const text = notes.markdown.trim() ? notes.markdown : notes.json && JSON.stringify(notes.json);
  if (!text) {
    if (meetingId) toast.warning('Could not confirm that your call notes were cleared.');
    return;
  }
  let retired = false;
  let unsubscribe: (() => void) | undefined;
  const retire = () => {
    retired = true;
    unsubscribe?.();
  };
  const id = toast.warning('Your call notes were not saved to the meeting', {
    description: 'Copy them before closing Meetily. Paste them into the meeting to keep them.',
    duration: Infinity,
    onDismiss: retire,
    action: {
      label: 'Copy notes',
      onClick: async event => {
        event.preventDefault();
        if (retired) return;
        try {
          await navigator.clipboard.writeText(text);
          retire();
          toast.dismiss(id);
        } catch {
          if (!retired) toast.error('Could not copy your notes. Please try again.');
        }
      },
    },
  });
  if (meetingId) {
    unsubscribe = onWorkspaceChange(['notes'], ({ deletedMeetingId }) => {
      if (deletedMeetingId !== meetingId) return;
      retire();
      toast.dismiss(id);
    });
  }
}

/**
 * Custom hook for managing recording stop lifecycle.
 * Handles the complex stop sequence: transcription wait → buffer flush → SQLite save → navigation.
 *
 * Features:
 * - Transcription completion polling (60s max, 500ms interval)
 * - Transcript buffer flush coordination
 * - SQLite meeting save with folder_path from sessionStorage
 * - Comprehensive analytics tracking (duration, word count, activation)
 * - Auto-navigation to meeting details
 * - Toast notifications for success/error
 * - Window exposure for Rust callbacks
 */
export function useRecordingStop(): UseRecordingStopReturn {
  // USE global state instead
  const recordingState = useRecordingState();
  const {
    status,
    setStatus,
    isStopping,
    isProcessing: isProcessingTranscript,
    isSaving: isSavingTranscript
  } = recordingState;

  const {
    transcriptsRef,
    flushBuffer,
    clearTranscripts,
    meetingTitle,
    markMeetingAsSaved,
  } = useTranscripts();

  const {
    refetchMeetings,
    setCurrentMeeting,
    setMeetings,
    meetings,
    setIsMeetingActive,
  } = useSidebar();

  const router = useRouter();

  // Guard to prevent duplicate/concurrent stop calls (e.g., from UI and tray simultaneously)
  const stopInProgressRef = useRef(false);

  // Main recording stop handler
  const handleRecordingStop = useCallback(async (isCallApi: boolean) => {
    // Guard: prevent duplicate/concurrent stop calls
    if (stopInProgressRef.current) {
      return;
    }
    stopInProgressRef.current = true;
    endAutomatedRecording();

    // Accidental taps: under 10s → discard, no meeting note.
    const MIN_MEETING_SECS = 10;
    let elapsedSecs = recordingState.recordingDuration ?? 0;
    let recordingStartedAtMs = 0;
    let recordingStartFallbackAtMs = 0;
    try {
      recordingStartedAtMs = Number(sessionStorage.getItem('recording_started_at') || '0');
      recordingStartFallbackAtMs = Number(sessionStorage.getItem('recording_start_fallback_at') || '0');
      if (recordingStartedAtMs > 0) {
        elapsedSecs = Math.max(elapsedSecs, (Date.now() - recordingStartedAtMs) / 1000);
      }
      sessionStorage.removeItem('recording_started_at');
      sessionStorage.removeItem('recording_start_fallback_at');
    } catch {
      /* ignore */
    }

    if (elapsedSecs > 0 && elapsedSecs < MIN_MEETING_SECS) {
      console.log(`Recording too short (${elapsedSecs.toFixed(1)}s) — discarding`);
      setIsMeetingActive(false);
      clearTranscripts();
      endLiveSession();
      try {
        // Stop-complete supplies the folder atomically. Never read a later
        // take's metadata or hold its stop guard while deleting this one.
        const folderPath = sessionStorage.getItem('last_recording_folder_path');
        sessionStorage.removeItem('last_recording_folder_path');
        sessionStorage.removeItem('last_recording_meeting_name');
        if (folderPath) {
          void invoke('discard_recording_folder', { folderPath }).catch((e) =>
            console.warn('Failed to discard short recording folder:', e),
          );
        }
      } catch {
        /* ignore cleanup errors */
      }
      toast.message('Recording cancelled', {
        description: `That take was under ${MIN_MEETING_SECS} seconds, so nothing was saved.`,
        duration: 5000,
      });
      void trackInteraction(() => Analytics.trackButtonClick('recording_discarded_too_short', 'home_page'));
      stopInProgressRef.current = false;
      setStatus(RecordingStatus.IDLE);
      return;
    }

    // Set status to STOPPING immediately
    setStatus(RecordingStatus.STOPPING);
    const stopStartTime = Date.now();

    try {
      console.log('Post-stop processing (new implementation)...', {
        stop_initiated_at: new Date(stopStartTime).toISOString(),
        current_transcript_count: transcriptsRef.current.length
      });

      // Note: stop_recording is already called by RecordingControls.stopRecordingAction
      // This function only handles post-stop processing (transcription wait, API call, navigation)
      console.log('Recording already stopped by RecordingControls, processing transcription...');

      // Wait for transcription to complete
      setStatus(RecordingStatus.PROCESSING_TRANSCRIPTS, 'Waiting for transcription...');
      console.log('Waiting for transcription to complete...');

      const MAX_WAIT_TIME = 60000; // 60 seconds maximum wait (increased for longer processing)
      const POLL_INTERVAL = 500; // Check every 500ms
      let elapsedTime = 0;
      let transcriptionComplete = false;

      // Listen for transcription-complete event
      const unlistenComplete = await listen('transcription-complete', () => {
        console.log('Received transcription-complete event');
        transcriptionComplete = true;
      });

      // Poll for transcription status
      while (elapsedTime < MAX_WAIT_TIME && !transcriptionComplete) {
        try {
          const status = await transcriptService.getTranscriptionStatus();
          console.log('Transcription status:', status);

          // Check if transcription is complete
          if (!status.is_processing && status.chunks_in_queue === 0) {
            console.log('Transcription complete - no active processing and no chunks in queue');
            transcriptionComplete = true;
            break;
          }

          // If no activity for more than 8 seconds and no chunks in queue, consider it done (increased from 5s to 8s)
          if (status.last_activity_ms > 8000 && status.chunks_in_queue === 0) {
            console.log('Transcription likely complete - no recent activity and empty queue');
            transcriptionComplete = true;
            break;
          }

          // Update user with current status
          if (status.chunks_in_queue > 0) {
            console.log(`Processing ${status.chunks_in_queue} remaining audio chunks...`);
            setStatus(RecordingStatus.PROCESSING_TRANSCRIPTS, `Processing ${status.chunks_in_queue} remaining chunks...`);
          }

          // Wait before next check
          await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL));
          elapsedTime += POLL_INTERVAL;
        } catch (error) {
          console.error('Error checking transcription status:', error);
          break;
        }
      }

      // Clean up listener
      console.log('🧹 CLEANUP: Cleaning up transcription-complete listener');
      unlistenComplete();

      if (!transcriptionComplete && elapsedTime >= MAX_WAIT_TIME) {
        console.warn('⏰ Transcription wait timeout reached after', elapsedTime, 'ms');
      } else {
        console.log('✅ Transcription completed after', elapsedTime, 'ms');
        // Wait longer for any late transcript segments (increased from 1s to 4s)
        console.log('⏳ Waiting for late transcript segments...');
        await new Promise(resolve => setTimeout(resolve, 4000));
      }

      // Final buffer flush: process ALL remaining transcripts regardless of timing
      const flushStartTime = Date.now();
      console.log('🔄 Final buffer flush: forcing processing of any remaining transcripts...', {
        flush_started_at: new Date(flushStartTime).toISOString(),
        time_since_stop: flushStartTime - stopStartTime,
        current_transcript_count: transcriptsRef.current.length
      });
      setStatus(RecordingStatus.PROCESSING_TRANSCRIPTS, 'Flushing transcript buffer...');
      flushBuffer();
      const flushEndTime = Date.now();
      console.log('✅ Final buffer flush completed', {
        flush_duration: flushEndTime - flushStartTime,
        total_time_since_stop: flushEndTime - stopStartTime,
        final_transcript_count: transcriptsRef.current.length
      });

      // NOTE: Status remains PROCESSING_TRANSCRIPTS until we start saving

      // Wait a bit more to ensure all transcript state updates have been processed
      console.log('Waiting for transcript state updates to complete...');
      await new Promise(resolve => setTimeout(resolve, 500));

      // Save to SQLite
      // NOTE: enabled to save COMPLETE transcripts after frontend receives all updates
      // This ensures user sees all transcripts streaming in before database save
      if (isCallApi && transcriptionComplete == true) {

        setStatus(RecordingStatus.SAVING, 'Saving meeting to database...');

        // Get fresh transcript state (ALL transcripts including late ones)
        const freshTranscripts = [...transcriptsRef.current];

        // Get folder_path and meeting_name from the atomic completion payload.
        const folderPath = sessionStorage.getItem('last_recording_folder_path');
        const savedMeetingName = sessionStorage.getItem('last_recording_meeting_name');
        const recordingStartedAt = Number.isFinite(recordingStartFallbackAtMs) && recordingStartFallbackAtMs > 0
          ? new Date(recordingStartFallbackAtMs).toISOString()
          : null;
        // A title typed during the call wins; otherwise the automatic title
        // gains its end time ("2:30–3:15 PM").
        const meetingName = finalLiveTitle(savedMeetingName || meetingTitle || 'New Meeting', new Date(stopStartTime));

        console.log('💾 Saving COMPLETE transcripts to database...', {
          transcript_count: freshTranscripts.length,
          meeting_name: meetingName,
          folder_path: folderPath,
          sample_text: freshTranscripts.length > 0 ? freshTranscripts[0].text.substring(0, 50) + '...' : 'none',
          last_transcript: freshTranscripts.length > 0 ? freshTranscripts[freshTranscripts.length - 1].text.substring(0, 30) + '...' : 'none',
        });

        const liveNotes = readLiveNotes();
        let meetingCommitted = false;
        try {
          const responseData = await storageService.saveMeeting(
            meetingName,
            freshTranscripts,
            folderPath,
            recordingStartedAt,
            liveNotes ? { markdown: liveNotes.markdown.trim() ? liveNotes.markdown : null, json: liveNotes.json } : null,
          );

          const meetingId = responseData.meeting_id;
          if (meetingId) {
            meetingCommitted = true;
            if (!liveNotes || responseData.notes_saved === true) {
              endLiveSession();
            } else {
              endLiveSession({ meetingId, notes: liveNotes });
              offerCallNotes(liveNotes, meetingId);
            }
            // Saving turns names given during the call into contacts; the
            // contact list is loaded once, so tell every screen to reload it.
            announceChange('people');
            announceChange('meetings', { meetingId });
            try {
              const { readPendingGroup, writePendingGroup } = await import('@/lib/groups');
              const pending = readPendingGroup();
              if (pending) {
                await invoke('api_set_meeting_group', { meetingId, groupId: pending.id });
                writePendingGroup(null);
                announceChange('groups');
              }
            } catch (error) {
              console.warn('Could not file this meeting into its group', error);
            }
          }
          if (!meetingId) {
            console.error('No meeting_id in response:', responseData);
            throw new Error('No meeting ID received from save operation');
          }

          let shouldDetectSummaryLanguage = false;
          try {
            shouldDetectSummaryLanguage = !(await applyPinnedSummaryLanguageToMeeting(meetingId));
          } catch (error) {
            console.warn('Failed to apply pinned summary language preference for new meeting:', error);
            toast.warning('Could not apply default summary language', {
              description: 'The meeting was saved, but the default summary language was not applied.',
            });
          }

          if (shouldDetectSummaryLanguage) {
            try {
              await detectAndCacheSummaryLanguage(
                meetingId,
                freshTranscripts.map(t => t.text)
              );
            } catch (error) {
              console.warn('Failed to detect summary language for new meeting:', error);
              toast.warning('Could not detect summary language', {
                description: 'The meeting was saved, but Auto could not detect the summary language.',
              });
            }
          }

          console.log('✅ Successfully saved COMPLETE meeting with ID:', meetingId);
          console.log('   Transcripts:', freshTranscripts.length);
          console.log('   folder_path:', folderPath);

          // Mark meeting as saved in IndexedDB (for recovery system)
          await markMeetingAsSaved();

          const labeled = freshTranscripts.filter((t) => !!t.speaker?.trim()).length;
          const labelRatio =
            freshTranscripts.length > 0 ? labeled / freshTranscripts.length : 0;
          console.log(
            `🏷️ Live speaker labels on save: ${labeled}/${freshTranscripts.length} (${Math.round(labelRatio * 100)}%)`
          );
          // Clean up session storage
          sessionStorage.removeItem('last_recording_folder_path');
          sessionStorage.removeItem('last_recording_meeting_name');
          // Clean up IndexedDB meeting ID (redundant with markMeetingAsSaved cleanup, but ensures cleanup)
          sessionStorage.removeItem('indexeddb_current_meeting_id');

          // Refetch meetings and set current meeting
          await refetchMeetings();

          try {
            const meetingData = await storageService.getMeeting(meetingId);
            if (meetingData) {
              setCurrentMeeting({
                id: meetingId,
                title: meetingData.title
              });
              console.log('✅ Current meeting set:', meetingData.title);
            }
          } catch (error) {
            console.warn('Could not fetch meeting details, using ID only:', error);
            setCurrentMeeting({ id: meetingId, title: meetingName });
          }

          // Mark as completed
          setStatus(RecordingStatus.COMPLETED);

          try {
            recordCompletion(meetingId, freshTranscripts);
          } catch (error) {
            console.warn('Could not prepare recording metrics:', error);
          }

          // Keep duplicate completions out through navigation. No pending
          // analytics callback owns the guard or can clear a later take.
          await new Promise(resolve => setTimeout(resolve, 350));
          router.push(`/meeting-details?id=${meetingId}&source=recording`);
          clearTranscripts();
          void trackInteraction(() => Analytics.trackPageView('meeting_details'));

        } catch (saveError) {
          if (!meetingCommitted && liveNotes) offerCallNotes(liveNotes);
          console.error('Failed to save meeting to database:', saveError);
          setStatus(RecordingStatus.ERROR, saveError instanceof Error ? saveError.message : 'Unknown error');
          toast.error('Failed to save meeting', {
            description: saveError instanceof Error ? saveError.message : 'Unknown error'
          });
          throw saveError;
        }
      }

      setIsMeetingActive(false);
    } catch (error) {
      console.error('Error in handleRecordingStop:', error);
      setStatus(RecordingStatus.ERROR, error instanceof Error ? error.message : 'Unknown error');
      return;
    } finally {
      // Always reset the guard flag when done
      stopInProgressRef.current = false;
    }
    setStatus(RecordingStatus.IDLE);
  }, [
    setStatus,
    transcriptsRef,
    flushBuffer,
    clearTranscripts,
    meetingTitle,
    markMeetingAsSaved,
    refetchMeetings,
    setCurrentMeeting,
    setMeetings,
    meetings,
    setIsMeetingActive,
    router,
    recordingState.recordingDuration,
  ]);

  // Expose handleRecordingStop function to window for Rust callbacks
  const handleRecordingStopRef = useRef(handleRecordingStop);
  useEffect(() => {
    handleRecordingStopRef.current = handleRecordingStop;
  });

  useEffect(() => {
    (window as any).handleRecordingStop = (callApi: boolean = true) => {
      handleRecordingStopRef.current(callApi);
    };

    // Cleanup on unmount
    return () => {
      delete (window as any).handleRecordingStop;
    };
  }, []);

  // Derive summaryStatus from RecordingStatus for backward compatibility
  const summaryStatus: SummaryStatus = status === RecordingStatus.PROCESSING_TRANSCRIPTS ? 'processing' : 'idle';

  return {
    handleRecordingStop,
    isStopping,
    isProcessingTranscript,
    isSavingTranscript,
    summaryStatus,
    setIsStopping: (value: boolean) => {
      setStatus(value ? RecordingStatus.STOPPING : RecordingStatus.IDLE);
    },
  };
}
