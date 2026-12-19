'use client';

/**
 * The recorder. With nothing recording it is the home page (search, quick
 * actions, what's next); during a call it is the live session. The record
 * card floats at the bottom in both.
 */
import { useState, useEffect, useRef, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { RecordingControls } from '@/components/RecordingControls';
import { useSidebar } from '@/components/Sidebar/SidebarProvider';
import { usePermissionCheck } from '@/hooks/usePermissionCheck';
import { useRecordingState, RecordingStatus } from '@/contexts/RecordingStateContext';
import { useConfig } from '@/contexts/ConfigContext';
import { PostCallHandoffCard } from '@/components/PostCallHandoffCard';
import { RecordingCardSlot } from '@/components/RecordingCardSlot';
import { HomeDashboard } from '@/components/home/HomeDashboard';
import { LiveSession } from '@/components/recording/LiveSession';
import Analytics from '@/lib/analytics';
import { SettingsModals } from './_components/SettingsModal';
import { useModalState } from '@/hooks/useModalState';
import { useRecordingStart } from '@/hooks/useRecordingStart';
import { useRecordingStop } from '@/hooks/useRecordingStop';
import { useTranscriptRecovery } from '@/hooks/useTranscriptRecovery';
import { TranscriptRecovery } from '@/components/TranscriptRecovery';

export default function Home() {
  const [showRecoveryDialog, setShowRecoveryDialog] = useState(false);
  const recoveryNavigation = useRef<ReturnType<typeof setTimeout>>();

  const { transcriptModelConfig, selectedDevices } = useConfig();
  const recordingState = useRecordingState();
  const { isRecording, status, isStopping, isProcessing, canRecoverTranscripts } = recordingState;

  const { hasMicrophone } = usePermissionCheck();
  const { refetchMeetings } = useSidebar();
  const { modals, messages, showModal, hideModal } = useModalState(transcriptModelConfig);
  const openLanguageSettings = useCallback(() => showModal('languageSettings'), [showModal]);
  const { handleRecordingStart, idleMutes, toggleIdleMute } = useRecordingStart(showModal);
  const { handleRecordingStop, setIsStopping } = useRecordingStop();

  const {
    recoverableMeetings,
    checkForRecoverableTranscripts,
    recoverMeeting,
    loadMeetingTranscripts,
    deleteRecoverableMeeting,
  } = useTranscriptRecovery();

  const router = useRouter();

  useEffect(() => {
    Analytics.trackPageView('home');
  }, []);

  // A Start (including preflight) retires the old dialog and its pending navigation.
  useEffect(() => {
    if (canRecoverTranscripts) void checkForRecoverableTranscripts();
    else setShowRecoveryDialog(false);
    return () => clearTimeout(recoveryNavigation.current);
  }, [checkForRecoverableTranscripts, canRecoverTranscripts]);

  // Offer recovery once per session.
  useEffect(() => {
    if (!canRecoverTranscripts || recoverableMeetings.length === 0) return;
    if (!sessionStorage.getItem('recovery_dialog_shown')) {
      setShowRecoveryDialog(true);
      sessionStorage.setItem('recovery_dialog_shown', 'true');
    }
  }, [recoverableMeetings, canRecoverTranscripts]);

  const handleRecovery = async (meetingId: string) => {
    try {
      const result = await recoverMeeting(meetingId);
      if (!result.success) return;
      const audio = result.audioRecoveryStatus;
      toast.success('Meeting recovered', {
        description: audio?.status === 'success' ? 'Transcript and audio recovered.'
          : audio?.status === 'partial' ? 'Transcript and mixed audio recovered. Source checkpoints kept for retry.'
          : audio?.status === 'failed' ? `Transcript recovered. Audio checkpoints kept: ${audio.message}`
          : 'Transcript recovered (no audio checkpoints were available).',
        action: result.meetingId
          ? { label: 'Open', onClick: () => router.push(`/meeting-details?id=${result.meetingId}`) }
          : undefined,
        duration: 10000,
      });
      if (recoverableMeetings.length === 1) sessionStorage.removeItem('recovery_dialog_shown');
      if (result.meetingId) {
        recoveryNavigation.current = setTimeout(() => router.push(`/meeting-details?id=${result.meetingId}`), 2000);
      }
      await refetchMeetings();
    } catch (error) {
      toast.error('Could not recover the meeting', {
        description: error instanceof Error ? error.message : 'Unknown error',
      });
      throw error;
    }
  };

  const handleDialogClose = () => {
    setShowRecoveryDialog(false);
    // Let the dialog show again next session if new recordings turn up.
    if (recoverableMeetings.length === 0) sessionStorage.removeItem('recovery_dialog_shown');
  };

  const isProcessingStop = status === RecordingStatus.PROCESSING_TRANSCRIPTS || isProcessing;
  const handingOff =
    status === RecordingStatus.PROCESSING_TRANSCRIPTS ||
    status === RecordingStatus.SAVING ||
    status === RecordingStatus.COMPLETED;
  const live = isRecording || isStopping || handingOff;

  return (
    <div className="flex h-full flex-col bg-af-panel">
      <SettingsModals modals={modals} messages={messages} onClose={hideModal} />

      {canRecoverTranscripts && recoverableMeetings.length > 0 && (
        <TranscriptRecovery
          isOpen={showRecoveryDialog}
          onClose={handleDialogClose}
          recoverableMeetings={recoverableMeetings}
          onRecover={handleRecovery}
          onDelete={deleteRecoverableMeeting}
          onLoadPreview={loadMeetingTranscripts}
        />
      )}

      <div className="relative flex min-h-0 flex-1 overflow-hidden">
        {live ? (
          <LiveSession
            isRecording={isRecording}
            isPaused={recordingState.isPaused}
            isProcessingStop={isProcessingStop}
            isStopping={isStopping || handingOff}
            onLanguageSettings={openLanguageSettings}
          />
        ) : (
          <div className="min-w-0 flex-1">
            <HomeDashboard />
          </div>
        )}

        {(hasMicrophone || isRecording) && !handingOff && (
          <RecordingCardSlot>
            <RecordingControls
              isRecording={isRecording}
              onRecordingStop={(callApi = true) => handleRecordingStop(callApi)}
              onRecordingStart={handleRecordingStart}
              idleMutes={idleMutes}
              onToggleIdleMute={toggleIdleMute}
              onStopInitiated={() => setIsStopping(true)}
              onTranscriptionError={(message) => showModal('errorAlert', message)}
              selectedDevices={selectedDevices}
            />
          </RecordingCardSlot>
        )}

        {handingOff && (
          <PostCallHandoffCard
            busy
            title={
              status === RecordingStatus.SAVING
                ? 'Saving your meeting'
                : status === RecordingStatus.COMPLETED
                  ? 'Opening your meeting'
                  : 'Finishing your recording'
            }
            detail={recordingState.statusMessage || 'The transcript is being finished and saved.'}
          />
        )}
      </div>
    </div>
  );
}
