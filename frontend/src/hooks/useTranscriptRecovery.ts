/**
 * useTranscriptRecovery Hook
 *
 * Orchestrates transcript recovery operations for interrupted meetings.
 * Provides functionality to detect, preview, and recover meetings from IndexedDB.
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { useRecordingState } from '@/contexts/RecordingStateContext';
import { indexedDBService, MeetingMetadata, StoredTranscript } from '@/services/indexedDBService';
import { storageService } from '@/services/storageService';
import { applyPinnedSummaryLanguageToMeeting } from '@/lib/summary-language-preferences';
import { toast } from 'sonner';
import { announceChange } from '@/lib/workspace-api';
import { clearSpeakerEdits, liveSpeakerFields } from '@/lib/live-speaker-edits';

interface AudioRecoveryStatus {
  status: 'success' | 'partial' | 'failed' | 'none';
  chunk_count: number;
  estimated_duration_seconds: number;
  audio_file_path?: string | null;
  message: string;
  cleanup_token?: string | null;
}

interface RecoveryScan {
  epoch: number;
  meetings: MeetingMetadata[];
}

async function idleEpoch(): Promise<number | null> {
  const state = await invoke<{
    recovery_epoch: number | null;
    is_recording: boolean;
    is_active: boolean;
    is_paused: boolean;
  }>('get_recording_state');
  if (state.is_recording || state.is_active || state.is_paused || !Number.isSafeInteger(state.recovery_epoch)) {
    return null;
  }
  return state.recovery_epoch;
}

export interface UseTranscriptRecoveryReturn {
  recoverableMeetings: MeetingMetadata[];
  isLoading: boolean;
  isRecovering: boolean;
  checkForRecoverableTranscripts: () => Promise<void>;
  recoverMeeting: (meetingId: string) => Promise<{ success: boolean; audioRecoveryStatus?: AudioRecoveryStatus | null; meetingId?: string }>;
  loadMeetingTranscripts: (meetingId: string) => Promise<StoredTranscript[]>;
  deleteRecoverableMeeting: (meetingId: string) => Promise<void>;
}

export function useTranscriptRecovery(): UseTranscriptRecoveryReturn {
  const [recoverableMeetings, setRecoverableMeetings] = useState<MeetingMetadata[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [isRecovering, setIsRecovering] = useState(false);
  const { canRecoverTranscripts } = useRecordingState();
  const revision = useRef(0);
  const offered = useRef<RecoveryScan | null>(null);

  useEffect(() => {
    if (!canRecoverTranscripts) {
      setRecoverableMeetings([]);
      setIsLoading(false);
      setIsRecovering(false);
    }
    return () => {
      revision.current++;
      offered.current = null;
    };
  }, [canRecoverTranscripts]);

  /**
   * Check for recoverable meetings in IndexedDB
   */
  const checkForRecoverableTranscripts = useCallback(async () => {
    if (!canRecoverTranscripts) return;
    const scan = ++revision.current;
    offered.current = null;
    setRecoverableMeetings([]);
    setIsRecovering(false);
    setIsLoading(true);
    try {
      // A reloaded WebView starts out idle even if native capture is live.
      const epoch = await idleEpoch();
      if (epoch === null || scan !== revision.current) return;
      await indexedDBService.deleteOldMeetings(7);
      if (scan !== revision.current) return;
      await indexedDBService.deleteSavedMeetings(24);
      if (scan !== revision.current) return;
      const meetings = await indexedDBService.getAllMeetings();
      if (scan !== revision.current) return;
      // Age is a display filter, not proof that the recorder has stopped.
      const cutoffTime = Date.now() - (7 * 24 * 60 * 60 * 1000);
      const secondsAgo = Date.now() - (2 * 1000);
      const recentMeetings = meetings.filter(m =>
        !m.savedToSQLite && m.lastUpdated > cutoffTime && m.lastUpdated < secondsAgo);

      // Verify audio checkpoint availability for each meeting
      const meetingsWithAudioStatus = await Promise.all(
        recentMeetings.map(async (meeting) => {
          if (meeting.folderPath) {
            try {
              const hasAudio = await invoke<boolean>('has_audio_checkpoints', {
                meetingFolder: meeting.folderPath
              });

              // If no audio files, clear folderPath to show "No audio" in UI
              return {
                ...meeting,
                folderPath: hasAudio ? meeting.folderPath : undefined
              };
            } catch (error) {
              console.warn('Failed to check audio for meeting:', error);
              // On error, assume no audio to be safe
              return { ...meeting, folderPath: undefined };
            }
          }
          return meeting;
        })
      );

      if (await idleEpoch() !== epoch || scan !== revision.current) return;
      // Keep original metadata for confirmation, even when the UI hides the
      // folder because there were no mixed checkpoints at scan time.
      offered.current = { epoch, meetings: recentMeetings };
      setRecoverableMeetings(meetingsWithAudioStatus);
    } catch (error) {
      console.error('Failed to check for recoverable transcripts:', error);
    } finally {
      if (scan === revision.current) setIsLoading(false);
    }
  }, [canRecoverTranscripts]);

  const stillIdle = useCallback(async (scan: RecoveryScan) => {
    if (offered.current !== scan) return false;
    const epoch = await idleEpoch();
    if (offered.current !== scan) return false;
    if (epoch === scan.epoch) return true;
    offered.current = null;
    setRecoverableMeetings([]);
    setIsRecovering(false);
    return false;
  }, []);

  const retireMeeting = useCallback((scan: RecoveryScan, meetingId: string) => {
    if (offered.current !== scan) return;
    scan.meetings = scan.meetings.filter(m => m.meetingId !== meetingId);
    setRecoverableMeetings(prev => prev.filter(m => m.meetingId !== meetingId));
  }, []);

  const currentMeeting = useCallback(async (scan: RecoveryScan, meetingId: string) => {
    const previous = scan.meetings.find(m => m.meetingId === meetingId);
    if (!previous || offered.current !== scan) return null;
    const metadata = await indexedDBService.getMeetingMetadata(meetingId);
    if (!metadata || metadata.savedToSQLite || metadata.startTime !== previous.startTime ||
        metadata.lastUpdated !== previous.lastUpdated || metadata.transcriptCount !== previous.transcriptCount ||
        metadata.folderPath !== previous.folderPath) {
      retireMeeting(scan, meetingId);
      return null;
    }
    return await stillIdle(scan) ? metadata : null;
  }, [retireMeeting, stillIdle]);

  /**
   * Load transcripts for preview
   */
  const loadMeetingTranscripts = useCallback(async (meetingId: string): Promise<StoredTranscript[]> => {
    try {
      return await indexedDBService.getTranscripts(meetingId);
    } catch (error) {
      console.error('Failed to load meeting transcripts:', error);
      return [];
    }
  }, []);

  /**
   * Recover a meeting from IndexedDB
   */
  const recoverMeeting = useCallback(async (meetingId: string): Promise<{ success: boolean; audioRecoveryStatus?: AudioRecoveryStatus | null; meetingId?: string }> => {
    const scan = offered.current;
    if (!scan) return { success: false };
    setIsRecovering(true);
    try {
      const transcripts = await loadMeetingTranscripts(meetingId);
      const metadata = await currentMeeting(scan, meetingId);
      if (!metadata) return { success: false };
      if (transcripts.length === 0) {
        throw new Error('No transcripts found for this meeting');
      }

      // The live manager's folder belongs to another session. Only this
      // IndexedDB row can identify the interrupted recording's files.
      const folderPath = metadata.folderPath;
      let audioRecoveryStatus: AudioRecoveryStatus;
      if (folderPath) {
        // Media errors are returned as statuses. A rejected command can mean
        // native ownership changed and must not be converted to a saved result.
        audioRecoveryStatus = await invoke<AudioRecoveryStatus>(
          'recover_audio_from_checkpoints',
          { meetingFolder: folderPath, recoveryEpoch: scan.epoch }
        );
        if (!(await currentMeeting(scan, meetingId))) return { success: false };
      } else {
        audioRecoveryStatus = {
          status: 'none',
          chunk_count: 0,
          estimated_duration_seconds: 0,
          message: 'No folder path available'
        };
      }

      const formattedTranscripts = transcripts.map((t, index) => ({
        id: t.id?.toString() || `${Date.now()}-${index}`,
        text: t.text,
        timestamp: t.timestamp,
        sequence_id: t.sequence_id ?? t.sequenceId ?? index,
        chunk_start_time: t.chunk_start_time,
        is_partial: t.is_partial || false,
        confidence: t.confidence,
        audio_start_time: t.audio_start_time,
        audio_end_time: t.audio_end_time,
        duration: t.duration,
        // An array position is not a native sequence ID. Never use it to
        // replay a turn edit onto an older row missing its sequence.
        ...liveSpeakerFields(meetingId, t.sequence_id ?? t.sequenceId, t.speaker ?? t.source, t.capture_source, t.matched_person_id),
      }));

      const saveResponse = await storageService.saveMeeting(
        metadata.title,
        formattedTranscripts,
        folderPath ?? null,
        new Date(metadata.startTime).toISOString()
      );

      const savedMeetingId = saveResponse.meeting_id;
      if (!savedMeetingId) throw new Error('The database did not confirm the recovered meeting.');
      if (!(await currentMeeting(scan, meetingId))) return { success: false };
      await indexedDBService.markMeetingSaved(meetingId);
      clearSpeakerEdits(meetingId);
      if (!(await stillIdle(scan))) return { success: false };
      // Named speakers in the recovered lines became contacts.
      announceChange('people');

      try {
        await applyPinnedSummaryLanguageToMeeting(savedMeetingId);
      } catch (error) {
        console.warn('Failed to apply pinned summary language to recovered meeting:', error);
        toast.warning('Could not apply default summary language', {
          description: 'The recovered meeting was saved, but the default summary language was not applied.',
        });
      }

      if (!(await stillIdle(scan))) return { success: false };
      if (folderPath && audioRecoveryStatus.status === 'success' && audioRecoveryStatus.cleanup_token) {
        try {
          await invoke('cleanup_checkpoints', {
            meetingFolder: folderPath,
            cleanupToken: audioRecoveryStatus.cleanup_token,
          });
        } catch (error) {
          // Non-fatal - don't fail recovery if cleanup fails
          console.warn('Checkpoint cleanup failed (non-fatal):', error);
        }
        if (!(await stillIdle(scan))) return { success: false };
      }

      retireMeeting(scan, meetingId);

      return {
        success: true,
        audioRecoveryStatus,
        meetingId: savedMeetingId
      };
    } catch (error) {
      if (offered.current !== scan) return { success: false };
      throw error instanceof Error ? error : new Error(String(error));
    } finally {
      if (offered.current === scan) setIsRecovering(false);
    }
  }, [currentMeeting, loadMeetingTranscripts, retireMeeting, stillIdle]);

  /**
   * Delete a recoverable meeting
   */
  const deleteRecoverableMeeting = useCallback(async (meetingId: string): Promise<void> => {
    try {
      const scan = offered.current;
      if (!scan || !(await currentMeeting(scan, meetingId))) return;
      await indexedDBService.deleteMeeting(meetingId);
      clearSpeakerEdits(meetingId);
      retireMeeting(scan, meetingId);
    } catch (error) {
      console.error('Failed to delete meeting:', error);
      throw error;
    }
  }, [currentMeeting, retireMeeting]);

  return {
    recoverableMeetings,
    isLoading,
    isRecovering,
    checkForRecoverableTranscripts,
    recoverMeeting,
    loadMeetingTranscripts,
    deleteRecoverableMeeting
  };
}
