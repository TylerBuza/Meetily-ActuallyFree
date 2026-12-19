import { useState, useCallback, useRef, useEffect, useMemo } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Transcript, MeetingMetadata, PaginatedTranscriptsResponse, TranscriptSegmentData } from "@/types";

const DEFAULT_PAGE_SIZE = 100;

interface UsePaginatedTranscriptsProps {
    meetingId: string | null;
    /** Optional initial timestamp (in seconds) from URL for loading the correct page */
    initialTimestamp?: number;
}

interface UsePaginatedTranscriptsReturn {
    metadata: MeetingMetadata | null;
    segments: TranscriptSegmentData[];
    transcripts: Transcript[];
    isLoading: boolean;
    isLoadingMore: boolean;
    hasMore: boolean;
    totalCount: number;
    loadedCount: number;
    error: string | null;

    // Actions
    loadMore: () => Promise<void>;
    reset: () => void;
    refetch: () => Promise<void>;
}

/**
 * Convert Transcript array to TranscriptSegmentData for virtualized display
 */
export function convertTranscriptsToSegments(transcripts: Transcript[]): TranscriptSegmentData[] {
    return transcripts.map(t => ({
        id: t.id,
        timestamp: t.audio_start_time ?? 0,
        missingAudioTime: !Number.isFinite(t.audio_start_time) || (t.audio_start_time ?? 0) < 0,
        endTime: t.audio_end_time,
        text: t.text,
        confidence: t.confidence,
        speaker: t.speaker,
    }));
}

export function usePaginatedTranscripts({
    meetingId,
    initialTimestamp,
}: UsePaginatedTranscriptsProps): UsePaginatedTranscriptsReturn {
    const [metadata, setMetadata] = useState<MeetingMetadata | null>(null);
    const [transcripts, setTranscripts] = useState<Transcript[]>([]);
    const [totalCount, setTotalCount] = useState(0);
    const [isLoading, setIsLoading] = useState(true);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [hasMore, setHasMore] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const offsetRef = useRef(0);
    const loadedMeetingIdRef = useRef<string | null>(null);
    const isLoadingRef = useRef(false);
    const lastLoadTimeRef = useRef(0); // Debounce protection
    const requestGenerationRef = useRef(0);
    const latestRefreshRef = useRef<{ meetingId: string; generation: number; done: Promise<void> } | null>(null);
    const activeMeetingIdRef = useRef(meetingId);
    activeMeetingIdRef.current = meetingId;

    // Reset state when meeting changes
    const reset = useCallback(() => {
        requestGenerationRef.current += 1;
        latestRefreshRef.current = null;
        setMetadata(null);
        setTranscripts([]);
        setTotalCount(0);
        setIsLoading(true);
        setIsLoadingMore(false);
        setHasMore(false);
        setError(null);
        offsetRef.current = 0;
    }, []);

    // Load meeting metadata
    const loadMetadata = useCallback(async (
        throwOnError = false,
        reportError = true,
        expectedGeneration = requestGenerationRef.current,
    ): Promise<MeetingMetadata | null> => {
        if (!meetingId) return null;
        const requestMeetingId = meetingId;

        try {
            const data = await invoke<MeetingMetadata>('api_get_meeting_metadata', {
                meetingId,
            });
            if (
                activeMeetingIdRef.current !== requestMeetingId ||
                requestGenerationRef.current !== expectedGeneration
            ) return null;
            setMetadata(data);
            return data;
        } catch (err) {
            if (
                activeMeetingIdRef.current !== requestMeetingId ||
                requestGenerationRef.current !== expectedGeneration
            ) return null;
            console.error('Failed to load meeting metadata:', err);
            if (reportError) setError('Failed to load meeting details');
            if (throwOnError) throw err;
            return null;
        }
    }, [meetingId]);

    // Load transcripts at specific offset
    const loadTranscriptsAtOffset = useCallback(async (
        offset: number,
        append: boolean = true,
        throwOnError = false,
        reportError = true,
        expectedGeneration = requestGenerationRef.current,
    ): Promise<Transcript[]> => {
        if (!meetingId) return [];
        const requestMeetingId = meetingId;

        try {
            const response = await invoke<PaginatedTranscriptsResponse>(
                'api_get_meeting_transcripts',
                {
                    meetingId,
                    limit: DEFAULT_PAGE_SIZE,
                    offset,
                }
            );

            if (
                activeMeetingIdRef.current !== requestMeetingId ||
                requestGenerationRef.current !== expectedGeneration
            ) return [];

            const newTranscripts = response.transcripts;

            if (append) {
                setTranscripts(prev => {
                    // Deduplicate by id
                    const existingIds = new Set(prev.map(t => t.id));
                    const uniqueNew = newTranscripts.filter(t => !existingIds.has(t.id));
                    // Sort by audio_start_time
                    return [...prev, ...uniqueNew].sort((a, b) =>
                        (a.audio_start_time ?? 0) - (b.audio_start_time ?? 0)
                    );
                });
            } else {
                setTranscripts(newTranscripts);
            }

            setHasMore(response.has_more);
            setTotalCount(response.total_count);
            offsetRef.current = offset + newTranscripts.length;

            return newTranscripts;
        } catch (err) {
            if (
                activeMeetingIdRef.current !== requestMeetingId ||
                requestGenerationRef.current !== expectedGeneration
            ) return [];
            console.error('Failed to load transcripts:', err);
            if (reportError) setError('Failed to load transcripts');
            if (throwOnError) throw err;
            return [];
        }
    }, [meetingId]);

    // Load next page with debounce protection
    const loadMore = useCallback(async () => {
        const now = Date.now();
        // Debounce: require at least 100ms between calls
        if (now - lastLoadTimeRef.current < 100) {
            return;
        }

        if (isLoadingRef.current || !hasMore || !meetingId || isLoading) return;

        lastLoadTimeRef.current = now;
        isLoadingRef.current = true;
        setIsLoadingMore(true);
        try {
            await loadTranscriptsAtOffset(offsetRef.current, true);
        } finally {
            setIsLoadingMore(false);
            isLoadingRef.current = false;
        }
    }, [hasMore, meetingId, loadTranscriptsAtOffset, isLoading]);

    // Force refetch of data (e.g., after retranscription)
    const refetch = useCallback(async () => {
        if (!meetingId || meetingId !== activeMeetingIdRef.current) return;

        const generation = ++requestGenerationRef.current;
        setIsLoading(true);
        const done = (async () => {
            try {
                const refreshedMetadata = await loadMetadata(true, false, generation);
                if (requestGenerationRef.current === generation && activeMeetingIdRef.current === meetingId) {
                    if (!refreshedMetadata) throw new Error('Meeting metadata unavailable');
                    await loadTranscriptsAtOffset(0, false, true, false, generation);
                }
            } finally {
                if (requestGenerationRef.current === generation) setIsLoading(false);
            }

            // A simultaneous title or speaker refresh may have superseded us.
            // It now owns the read that opens the page's auto-summary gate.
            const next = latestRefreshRef.current;
            if (next?.meetingId === meetingId && next.generation > generation) return next.done;
        })();
        latestRefreshRef.current = { meetingId, generation, done };
        await done;
    }, [meetingId, loadMetadata, loadTranscriptsAtOffset]);

    // Initial load
    useEffect(() => {
        if (!meetingId) {
            loadedMeetingIdRef.current = null;
            reset();
            return;
        }

        // Avoid reloading the same meeting
        if (loadedMeetingIdRef.current === meetingId) return;
        loadedMeetingIdRef.current = meetingId;

        reset();
        const expectedGeneration = requestGenerationRef.current;

        const loadInitial = async () => {
            setIsLoading(true);
            try {
                const initialMetadata = await loadMetadata(false, true, expectedGeneration);
                if (!initialMetadata || requestGenerationRef.current !== expectedGeneration) return;
                await loadTranscriptsAtOffset(0, false, false, true, expectedGeneration);
            } finally {
                if (requestGenerationRef.current === expectedGeneration) {
                    setIsLoading(false);
                }
            }
        };

        loadInitial();
    }, [meetingId, reset, loadMetadata, loadTranscriptsAtOffset]);

    // Convert to segments (memoized)
    const segments = useMemo(() =>
        convertTranscriptsToSegments(transcripts),
        [transcripts]
    );

    return {
        metadata,
        segments,
        transcripts,
        isLoading,
        isLoadingMore,
        hasMore,
        totalCount,
        loadedCount: transcripts.length,
        error,
        loadMore,
        reset,
        refetch,
    };
}
