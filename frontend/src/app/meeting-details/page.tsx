"use client"
import { useSidebar } from "@/components/Sidebar/SidebarProvider";
import { useState, useEffect, useCallback, useRef, Suspense } from "react";
import type { MeetingMetadata, Transcript, Summary } from "@/types";
import PageContent from "./page-content";
import { useRouter, useSearchParams } from "next/navigation";
import Analytics from "@/lib/analytics";
import { invoke } from "@tauri-apps/api/core";
import { PostCallHandoffCard } from "@/components/PostCallHandoffCard";
import { Spinner } from "@/components/ui/spinner";
import { useConfig } from "@/contexts/ConfigContext";
import { usePaginatedTranscripts } from "@/hooks/usePaginatedTranscripts";
import { shouldSetUpAutoSummary } from "@/lib/meeting-summary-policy";

interface MeetingDetailsResponse extends MeetingMetadata {
  transcripts: Transcript[];
}

function MeetingDetailsContent() {
  const searchParams = useSearchParams();
  const meetingId = searchParams.get('id');
  const source = searchParams.get('source'); // Check if navigated from recording
  // Search results link straight to a line (t) and a moment in the audio (ts).
  const focusTranscriptId = searchParams.get('t');
  const focusTimeParam = searchParams.get('ts');
  const focusTime = focusTimeParam !== null && Number.isFinite(Number(focusTimeParam)) ? Number(focusTimeParam) : null;
  const { setCurrentMeeting, refetchMeetings } = useSidebar();
  const { isAutoSummary, setModelConfig } = useConfig(); // Get auto-summary toggle state
  const router = useRouter();
  const [meetingDetails, setMeetingDetails] = useState<MeetingDetailsResponse | null>(null);
  const [meetingSummary, setMeetingSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [shouldAutoGenerate, setShouldAutoGenerate] = useState<boolean>(false);
  const [hasCheckedAutoGen, setHasCheckedAutoGen] = useState<boolean>(false);
  const [canAutoGenerate, setCanAutoGenerate] = useState(false);
  const autoGenerationSetupMeetingRef = useRef<string | null>(null);
  const autoGenerationSetupRef = useRef(0);
  const activeMeetingIdRef = useRef(meetingId);
  activeMeetingIdRef.current = meetingId;

  // Use pagination hook for efficient transcript loading
  const {
    metadata,
    segments,
    transcripts,
    isLoadingMore,
    hasMore,
    totalCount,
    loadedCount,
    loadMore,
    refetch,
    error: transcriptError,
  } = usePaginatedTranscripts({ meetingId: meetingId || '' });

  // Check if gemma3:1b model is available in Ollama
  const checkForGemmaModel = useCallback(async (): Promise<boolean> => {
    try {
      const models = await invoke('get_ollama_models', { endpoint: null }) as any[];
      const hasGemma = models.some((m: any) => m.name === 'gemma3:1b');
      console.log('🔍 Checked for gemma3:1b:', hasGemma);
      return hasGemma;
    } catch (error) {
      console.error('❌ Failed to check Ollama models:', error);
      return false;
    }
  }, []);

  // Set up auto-generation - respects DB as source of truth
  const setupAutoGeneration = useCallback(async () => {
    if (!meetingId || hasCheckedAutoGen || autoGenerationSetupMeetingRef.current === meetingId) return;
    const setupMeetingId = meetingId;
    const setupGeneration = ++autoGenerationSetupRef.current;
    const isCurrentSetup = () =>
      activeMeetingIdRef.current === setupMeetingId &&
      autoGenerationSetupRef.current === setupGeneration;
    autoGenerationSetupMeetingRef.current = setupMeetingId;

    if (!shouldSetUpAutoSummary(source, isAutoSummary)) {
      console.log(source === 'recording'
        ? 'Auto Summary is disabled, skipping automatic generation'
        : 'Not from recording navigation, skipping auto-generation');
      setHasCheckedAutoGen(true);
      return;
    }

    try {
      // Check what's currently in database
      const currentConfig = await invoke('api_get_model_config') as any;
      if (!isCurrentSetup()) return;

      // If DB already has a model, use it (never override!)
      if (currentConfig && currentConfig.model) {
        console.log('Using existing model from DB:', currentConfig.model);
        setShouldAutoGenerate(true);
        setHasCheckedAutoGen(true);
        return;
      }

      // DB is empty - check if gemma3:1b exists as fallback
      const hasGemma = await checkForGemmaModel();
      if (!isCurrentSetup()) return;

      if (hasGemma) {
        console.log('💾 DB empty, using gemma3:1b as initial default');

        const fallbackConfig = {
          provider: 'ollama' as const,
          model: 'gemma3:1b',
          whisperModel: 'large-v3',
          apiKey: null,
          ollamaEndpoint: null,
        };
        await invoke('api_save_model_config', fallbackConfig);
        if (!isCurrentSetup()) return;
        setModelConfig(fallbackConfig);
        const { emit } = await import('@tauri-apps/api/event');
        if (!isCurrentSetup()) return;
        await emit('model-config-updated', fallbackConfig);
        if (!isCurrentSetup()) return;

        setShouldAutoGenerate(true);
      } else {
        console.log('⚠️ No model configured and gemma3:1b not found');
      }
    } catch (error) {
      console.error('❌ Failed to setup auto-generation:', error);
    }

    if (isCurrentSetup()) setHasCheckedAutoGen(true);
  }, [hasCheckedAutoGen, meetingId, checkForGemmaModel, source, isAutoSummary, setModelConfig]);

  // Metadata owns meeting identity/title. Transcript page changes are handled
  // separately so loading another page cannot restore an older title.
  useEffect(() => {
    if (!metadata || !meetingId || meetingId === 'intro-call' || metadata.id !== meetingId) return;

    console.log('Meeting metadata loaded:', metadata);
    setMeetingDetails((current) => ({
      ...metadata,
      transcripts: current?.id === metadata.id ? current.transcripts : [],
    }));
    setCurrentMeeting({ id: metadata.id, title: metadata.title });
  }, [metadata, meetingId, setCurrentMeeting]);

  useEffect(() => {
    setMeetingDetails((current) =>
      current && current.id === meetingId ? { ...current, transcripts } : current
    );
  }, [transcripts, meetingId]);

  // Handle transcript loading errors
  useEffect(() => {
    if (transcriptError) {
      console.error('Error loading transcripts:', transcriptError);
      setError(transcriptError);
    }
  }, [transcriptError]);

  // Extract fetchMeetingDetails for use in child components (now refetches via hook)
  const fetchMeetingDetails = useCallback(async () => {
    if (!meetingId || meetingId === 'intro-call') {
      return;
    }

    await refetch();
  }, [meetingId, refetch]);

  // Reset states when meetingId changes (prevent race conditions)
  useEffect(() => {
    setMeetingDetails(null);
    setMeetingSummary(null);
    setError(null);
    // Reset auto-generation state to allow new meeting to be checked
    setHasCheckedAutoGen(false);
    setShouldAutoGenerate(false);
    setCanAutoGenerate(false);
    autoGenerationSetupMeetingRef.current = null;
    autoGenerationSetupRef.current += 1;
  }, [meetingId]);

  useEffect(() => {
    if (!meetingId || meetingId === 'intro-call') {
      setError("No meeting selected");
      Analytics.trackPageView('meeting_details');
    }
  }, [meetingId]);

  // Auto-generation check: runs when meeting is loaded with no summary
  useEffect(() => {
    const checkAutoGen = async () => {
      // Only auto-generate if:
      // 1. We have meeting details
      // 2. No summary exists
      // 3. Meeting has transcripts
      // 4. Haven't checked yet
      if (
        meetingDetails && meetingDetails.id === meetingId &&
        canAutoGenerate &&
        meetingSummary === null &&
        meetingDetails.transcripts &&
        meetingDetails.transcripts.length > 0 &&
        !hasCheckedAutoGen
      ) {
        console.log('No summary found, checking for auto-generation...');
        await setupAutoGeneration();
      }
    };

    checkAutoGen();
  }, [meetingId, meetingDetails, meetingSummary, canAutoGenerate, hasCheckedAutoGen, setupAutoGeneration]);

  const finishAutoGeneration = useCallback(() => {
    if (activeMeetingIdRef.current !== meetingId) return;
    // Stop or a manual start also supersedes a slow post-call model lookup.
    autoGenerationSetupRef.current += 1;
    setHasCheckedAutoGen(true);
    setShouldAutoGenerate(false);
  }, [meetingId]);

  if (error) {
    return (
      <div className="flex h-full items-center justify-center">
        <div className="text-center">
          <p className="text-af-danger mb-4">{error}</p>
          <button
            onClick={() => router.push('/')}
            className="px-4 py-2 bg-af-accent text-af-on-accent rounded hover:bg-af-accent-hover"
          >
            Go Back
          </button>
        </div>
      </div>
    );
  }

  // Initial load only. Once meetingDetails exists, keep PageContent mounted —
  // flipping isLoadingTranscripts used to unmount it and wipe in-flight summary
  // state (status + just-generated aiSummary).
  // A route change renders before the reset effect. Never attach the new
  // route's post-call workflow to the previous meeting's header/transcripts.
  if (!meetingDetails || meetingDetails.id !== meetingId) {
    return (
      <div className="h-full bg-[var(--af-panel)]">
        {source === 'recording' ? (
          <PostCallHandoffCard
            busy
            title="Opening your meeting"
            detail="Getting the transcript ready."
          />
        ) : (
          // Shown only if loading takes a moment; quick loads go straight to the meeting.
          <div className="af-appear flex h-full items-center justify-center" style={{ '--af-i': 10 } as React.CSSProperties}>
            <Spinner className="h-6 w-6 text-[var(--af-text-2)]" />
          </div>
        )}
      </div>
    );
  }

  return <PageContent
    meeting={meetingDetails}
    summaryData={meetingSummary}
    focusTranscriptId={focusTranscriptId}
    focusTime={focusTime}
    isPostCallRecording={source === 'recording'}
    shouldAutoGenerate={shouldAutoGenerate}
    onAutoGenerateComplete={finishAutoGeneration}
    onSummaryReady={(summary, idle) => {
      setMeetingSummary(summary);
      setCanAutoGenerate(!!idle);
    }}
    onMeetingUpdated={async () => {
      await Promise.allSettled([fetchMeetingDetails(), refetchMeetings()]);
    }}
    onRefetchTranscripts={refetch}
    // Pagination props for efficient transcript loading
    segments={segments}
    hasMore={hasMore}
    isLoadingMore={isLoadingMore}
    totalCount={totalCount}
    loadedCount={loadedCount}
    onLoadMore={loadMore}
  />;
}

export default function MeetingDetails() {
  return (
    <Suspense fallback={
      <div className="af-appear flex h-full items-center justify-center" style={{ '--af-i': 10 } as React.CSSProperties}>
        <Spinner className="h-6 w-6 text-[var(--af-text-2)]" />
      </div>
    }>
      <MeetingDetailsContent />
    </Suspense>
  );
}
