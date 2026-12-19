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

interface Snapshot {
    metadata: MeetingMetadata | null;
    transcripts: Transcript[];
    totalCount: number;
    nextOffset: number | null;
    isLoading: boolean;
    isLoadingMore: boolean;
    error: string | null;
}

function initialState(): Snapshot {
    return {
        metadata: null, transcripts: [], totalCount: 0, nextOffset: null,
        isLoading: true, isLoadingMore: false, error: null,
    };
}

function fetchPage(meetingId: string, offset: number) {
    return invoke<PaginatedTranscriptsResponse>('api_get_meeting_transcripts', {
        meetingId, limit: DEFAULT_PAGE_SIZE, offset,
    });
}

function readPage(response: PaginatedTranscriptsResponse, previous?: Snapshot) {
    // Native pages are already ordered by recording seconds and SQLite rowid.
    // Preserve that order, including rows with equal or missing timestamps.
    const transcripts = previous ? previous.transcripts.slice() : [];
    const ids = new Set(transcripts.map(row => row.id));
    const previousLength = transcripts.length;
    for (const row of response.transcripts) {
        if (ids.has(row.id)) continue;
        ids.add(row.id);
        transcripts.push(row);
    }
    // SQL OFFSET counts every returned row, even a duplicate. Stop if a page
    // makes no progress. A new transcript after post-call edits starts at zero.
    const offset = (previous?.nextOffset ?? 0) + response.transcripts.length;
    const totalCount = previous ? Math.min(previous.totalCount, response.total_count) : response.total_count;
    const more = response.has_more && transcripts.length > previousLength && offset < totalCount;
    return { transcripts, totalCount, nextOffset: more ? offset : null };
}

export function usePaginatedTranscripts({ meetingId }: UsePaginatedTranscriptsProps): UsePaginatedTranscriptsReturn {
    const [state, setState] = useState(initialState);
    const snapshot = useRef(state);
    const activeMeeting = useRef<string | null>(null);
    const loadedMeeting = useRef<string | null>(null);
    const latestRefresh = useRef<Promise<void> | null>(null);

    // Search, the scroll listener and the intersection observer can all request
    // the same page before React renders. Claim its snapshot synchronously.
    // Only its owner can publish rows or release the loading flag.
    const publish = useCallback((next: Snapshot) => {
        snapshot.current = next;
        setState(next);
    }, []);
    const owns = useCallback((request: Snapshot) =>
        snapshot.current === request && activeMeeting.current === meetingId, [meetingId]);
    const reset = useCallback(() => {
        latestRefresh.current = null;
        publish(initialState());
    }, [publish]);

    const loadMore = useCallback(async () => {
        if (!meetingId || !owns(state) || state.metadata?.id !== meetingId ||
            state.isLoading || state.isLoadingMore || state.nextOffset === null) return;

        const request = { ...state, isLoadingMore: true };
        publish(request);
        try {
            const response = await fetchPage(meetingId, state.nextOffset);
            if (!owns(request)) return;
            publish({ ...state, ...readPage(response, state) });
        } catch (err) {
            if (!owns(request)) return;
            console.error('Failed to load transcripts:', err);
            publish({ ...state, nextOffset: null, error: 'Failed to load transcripts' });
        }
    }, [meetingId, owns, publish, state]);

    const loadFirst = useCallback(async (refresh: boolean) => {
        if (!meetingId || activeMeeting.current !== meetingId) return;
        let request = refresh
            ? { ...snapshot.current, isLoading: true, isLoadingMore: false }
            : initialState();
        publish(request);
        let message = 'Failed to load meeting details';
        try {
            const metadata = await invoke<MeetingMetadata>('api_get_meeting_metadata', { meetingId });
            if (!owns(request)) return;
            // Open the header early. On refresh, keep the old roster and rows
            // together until both replacements have arrived successfully.
            if (!refresh) {
                request = { ...request, metadata };
                publish(request);
            }
            message = 'Failed to load transcripts';
            const response = await fetchPage(meetingId, 0);
            if (!owns(request)) return;
            publish({ ...request, metadata, ...readPage(response), isLoading: false, error: null });
        } catch (err) {
            if (!owns(request)) return;
            console.error(`${message}:`, err);
            publish({ ...request, isLoading: false, error: refresh ? request.error : message });
            if (refresh) throw err;
        }
    }, [meetingId, owns, publish]);
    const refetch = useCallback(() => {
        if (!meetingId || activeMeeting.current !== meetingId) return Promise.resolve();
        const done: Promise<void> = loadFirst(true).then(() => {
            // Auto-summary must wait for the newest successful replacement,
            // even when another refresh superseded this commit's page read.
            const next = latestRefresh.current;
            if (activeMeeting.current === meetingId && next && next !== done) return next;
        });
        latestRefresh.current = done;
        return done;
    }, [meetingId, loadFirst]);

    useEffect(() => {
        activeMeeting.current = meetingId;
        // An effect replay on the same route can join the initial request.
        if (loadedMeeting.current !== meetingId) {
            loadedMeeting.current = meetingId;
            latestRefresh.current = null;
            if (meetingId) void loadFirst(false);
            else reset();
        }
        return () => { activeMeeting.current = null; };
    }, [meetingId, reset, loadFirst]);

    const { nextOffset, ...data } = state;
    const segments = useMemo(() => convertTranscriptsToSegments(state.transcripts), [state.transcripts]);
    return {
        ...data,
        segments,
        hasMore: nextOffset !== null,
        loadedCount: state.transcripts.length,
        loadMore,
        reset,
        refetch,
    };
}
