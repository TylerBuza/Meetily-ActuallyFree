'use client';

import React, { createContext, useContext, useState, useEffect, useRef, useCallback, ReactNode, MutableRefObject, useMemo } from 'react';
import { Transcript, TranscriptUpdate, DetectedSpeaker } from '@/types';
import { toast } from 'sonner';
import { useRecordingState } from './RecordingStateContext';
import { transcriptService } from '@/services/transcriptService';
import { recordingService, type RecordingCompletion } from '@/services/recordingService';
import { indexedDBService } from '@/services/indexedDBService';
import { isUserSpeaker, replaceSpeakerComponent, speakerColorIndexMap, speakerKey, splitSpeakerLabel } from '@/utils/speakerUtils';
import { activeSpeakerMeeting, clearSpeakerEdits, liveSpeakerFields, persistSpeakerRename, persistTurnSpeaker } from '@/lib/live-speaker-edits';

function byRecordingTime(a: Transcript, b: Transcript) {
  return (a.audio_start_time ?? a.chunk_start_time ?? 0) - (b.audio_start_time ?? b.chunk_start_time ?? 0)
    || (a.sequence_id ?? 0) - (b.sequence_id ?? 0);
}

function liveTurn(update: TranscriptUpdate, meetingId: string | null): Transcript {
  const { recording_id: _recordingId, source, capture_source, matched_person_id, ...turn } = update;
  return {
    ...turn,
    id: `seg_${update.sequence_id}`,
    ...liveSpeakerFields(meetingId, update.sequence_id, source, capture_source, matched_person_id),
  };
}

function editedTurn(turn: Transcript, speaker: string): Transcript {
  return { ...turn, speaker: speaker || undefined, speaker_edited: true, matched_person_id: undefined };
}

interface TranscriptContextType {
  transcripts: Transcript[];
  transcriptsRef: MutableRefObject<Transcript[]>;
  addTranscript: (update: TranscriptUpdate) => void;
  copyTranscript: () => void;
  flushBuffer: () => void;
  meetingTitle: string;
  setMeetingTitle: (title: string) => void;
  clearTranscripts: (recordingId?: string | null) => void;
  currentMeetingId: string | null;
  canCompleteRecording: (recordingId: string) => boolean;
  reconcileStoppedRecording: (completion: RecordingCompletion) => Promise<void>;
  discardRecording: (recordingId?: string | null) => void;
  markMeetingAsSaved: (recordingId?: string | null) => Promise<void>;
  detectedSpeakers: DetectedSpeaker[];
  speakerMap: Record<string, string>;
  renameSpeaker: (oldName: string, newName: string) => void;
  reassignSegment: (segmentId: string, newSpeaker: string) => void;
  mergeSpeakers: (sourceSpeaker: string, targetSpeaker: string) => void;
}

const TranscriptContext = createContext<TranscriptContextType | undefined>(undefined);

export function TranscriptProvider({ children }: { children: ReactNode }) {
  const [transcripts, setTranscripts] = useState<Transcript[]>([]);
  const [meetingTitle, setMeetingTitle] = useState('+ New Call');
  const [currentMeetingId, setCurrentMeetingId] = useState<string | null>(null);
  const [speakerMap, setSpeakerMap] = useState<Record<string, string>>({});
  const { isRecording, recordingId } = useRecordingState();
  const boundMeeting = useRef<string | null>(null);
  const retiredMeeting = useRef<string | null>(null);
  const transcriptsRef = useRef<Transcript[]>(transcripts);
  const transcriptBufferRef = useRef(new Map<number, Transcript>());
  const publishedIds = useRef(new Set<number>());

  // Stop reads the ref after flushing. React may batch that flush with a
  // final rename, a history response or a navigation.
  const publish = useCallback((next: Transcript[]) => {
    transcriptsRef.current = next;
    setTranscripts(next);
  }, []);

  const append = useCallback((incoming: Transcript[]) => {
    if (!incoming.length) return;
    const current = transcriptsRef.current;
    const seen = publishedIds.current;
    // Both tracks can say the same words at exactly the same instant. Only
    // the event ID identifies a duplicate, including event zero.
    const added = incoming.filter(({ sequence_id }) => {
      if (sequence_id === undefined) return true;
      if (seen.has(sequence_id)) return false;
      seen.add(sequence_id);
      return true;
    });
    if (added.length) publish([...current, ...added].sort(byRecordingTime));
  }, [publish]);

  const flushBuffer = useCallback(() => {
    const buffer = transcriptBufferRef.current;
    append(Array.from(buffer.values()));
    buffer.clear();
  }, [append]);

  const clearTranscripts = useCallback((id?: string | null) => {
    if (id && boundMeeting.current && id !== boundMeeting.current) return;
    transcriptBufferRef.current.clear();
    publishedIds.current.clear();
    publish([]);
    setSpeakerMap({});
  }, [publish]);

  // Start and a late completion can arrive in the same render. Use the
  // synchronous owner before consuming any Stop metadata or clearing a take.
  const canCompleteRecording = useCallback((id: string) =>
    id !== retiredMeeting.current && (!boundMeeting.current || id === boundMeeting.current), []);

  // Either the Start event or a native state read can establish this ID
  // first. A delayed second acknowledgement must not erase the first turns.
  const bindMeeting = useCallback((
    meetingId: string, name?: string | null, folder?: string | null,
  ) => {
    if (meetingId === boundMeeting.current || meetingId === retiredMeeting.current) return;
    if (meetingId !== activeSpeakerMeeting()) clearTranscripts();
    const now = Date.now();
    const title = name || `Meeting ${new Date(now).toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-')}`;
    sessionStorage.setItem('indexeddb_current_meeting_id', meetingId);
    boundMeeting.current = meetingId;
    setCurrentMeetingId(meetingId);
    setMeetingTitle(title);
    void indexedDBService.saveMeetingMetadata({
      meetingId, title, startTime: now, lastUpdated: now,
      transcriptCount: 0, savedToSQLite: false, folderPath: folder ?? undefined,
    });
  }, [clearTranscripts]);

  // Register once. Replacing listeners on a meeting ID change could lose
  // the first buffered turn or save it under the previous recording's key.
  useEffect(() => {
    let disposed = false;
    const listeners: Array<() => void> = [];
    function register(unlisten: () => void) {
      if (disposed) unlisten();
      else listeners.push(unlisten);
    }
    const failed = (error: unknown) => console.error('Failed to register recording recovery:', error);
    recordingService.onRecordingStarted(payload => {
      if (disposed) return;
      bindMeeting(payload.recording_id || `meeting-${crypto.randomUUID()}`, payload.meeting_name, payload.folder_path);
    }).then(register, failed);
    recordingService.onRecordingStopped(payload => {
      if (disposed) return;
      const meetingId = activeSpeakerMeeting();
      if (!meetingId || !payload.folder_path) return;
      if (payload.recording_id && payload.recording_id !== meetingId) return;
      void indexedDBService.attachRecordingFolder(meetingId, payload.folder_path);
    }).then(register, failed);

    let processingTimer: ReturnType<typeof setTimeout> | undefined;
    transcriptService.onTranscriptUpdate(update => {
      if (disposed) return;
      const meetingId = activeSpeakerMeeting();
      // A new take that missed its Start event will replay these turns from
      // native history once the state poll confirms the recording ID.
      if (update.recording_id && update.recording_id !== meetingId) return;
      const buffer = transcriptBufferRef.current;
      if (buffer.has(update.sequence_id) || publishedIds.current.has(update.sequence_id)) return;
      // Store the raw event. Edits are journaled separately by sequence ID.
      if (meetingId) void indexedDBService.saveTranscript(meetingId, update);
      buffer.set(update.sequence_id, liveTurn(update, meetingId));
      processingTimer ??= setTimeout(() => {
        processingTimer = undefined;
        flushBuffer();
      }, 10);
    }).then(register, error => {
      if (disposed) return;
      console.error('Failed to register transcript listener:', error);
      toast.error('Live transcript is unavailable', { description: 'Restart Meetily. If it keeps happening, check the logs.' });
    });

    return () => {
      disposed = true;
      clearTimeout(processingTimer);
      listeners.forEach(unlisten => unlisten());
    };
  }, [bindMeeting, flushBuffer]);

  // Reload and Stop can race live events. Append only missing IDs, preserving
  // any newer edits, and keep raw evidence in IndexedDB under the same key.
  const syncHistory = useCallback(async (meetingId: string, current: () => boolean) => {
    const history = await transcriptService.getTranscriptHistory(meetingId);
    if (!current() || meetingId !== activeSpeakerMeeting()) return;
    // Native IDs are strings; IndexedDB has its own auto-increment key.
    const updates: TranscriptUpdate[] = history.map(segment => ({
      text: segment.text,
      timestamp: segment.display_time,
      source: segment.speaker ?? '',
      sequence_id: segment.sequence_id,
      chunk_start_time: segment.audio_start_time,
      is_partial: false,
      confidence: segment.confidence,
      audio_start_time: segment.audio_start_time,
      audio_end_time: segment.audio_end_time,
      duration: segment.duration,
      capture_source: segment.capture_source,
      matched_person_id: segment.matched_person_id,
    }));
    append(updates.map((update, index) => ({ ...liveTurn(update, meetingId), id: history[index].id })));
    void indexedDBService.saveMissingHistory(meetingId, updates);
  }, [append]);

  useEffect(() => {
    if (!isRecording || !recordingId) return;
    let disposed = false;
    const meetingId = recordingId;
    const syncFromBackend = async () => {
      if (boundMeeting.current !== meetingId) {
        const before = activeSpeakerMeeting();
        const [name, folder] = await Promise.all([
          recordingService.getRecordingMeetingName().catch(() => null),
          recordingService.getMeetingFolderPath().catch(() => null),
        ]);
        if (disposed || (before !== activeSpeakerMeeting() && meetingId !== activeSpeakerMeeting())) return;
        bindMeeting(meetingId, name, folder);
      }
      await syncHistory(meetingId, () => !disposed);
    };
    void syncFromBackend().catch(error => console.error('Failed to sync transcript history:', error));
    return () => { disposed = true; };
  }, [isRecording, recordingId, bindMeeting, syncHistory]);

  const reconcileStoppedRecording = useCallback(async (completion: RecordingCompletion) => {
    const { recording_id: id, transcript_count: count } = completion;
    if (!id) return;
    // The targeted completion may be our first acknowledgement after reload.
    if (!boundMeeting.current) bindMeeting(id, completion.meeting_name, completion.folder_path);
    if (boundMeeting.current !== id) throw new Error('This recording is no longer active.');
    flushBuffer();
    if (count == null || publishedIds.current.size >= count) return;
    let accepting = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Use the existing four-second delivery budget for a single scoped
      // history read. A stalled IPC must not block saving available words.
      await Promise.race([
        syncHistory(id, () => accepting),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 4000); }),
      ]);
    } catch (error) {
      console.warn('Could not recover final transcript events:', error);
    } finally {
      accepting = false;
      clearTimeout(timer);
    }
    if (boundMeeting.current !== id) throw new Error('This recording is no longer active.');
    flushBuffer();
    if (publishedIds.current.size < count) {
      toast.error('Some transcript updates could not be recovered. Saving the available lines.');
    }
  }, [bindMeeting, flushBuffer, syncHistory]);

  const addTranscript = useCallback((update: TranscriptUpdate) => {
    const meetingId = activeSpeakerMeeting();
    if (!update.recording_id || update.recording_id === meetingId) append([liveTurn(update, meetingId)]);
  }, [append]);

  const copyTranscript = useCallback(() => {
    const formatTime = (seconds: number | undefined): string => {
      if (seconds === undefined) return '[--:--]';
      const totalSecs = Math.floor(seconds);
      const mins = Math.floor(totalSecs / 60);
      const secs = totalSecs % 60;
      return `[${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}]`;
    };

    const fullTranscript = transcripts
      .map(t => `${formatTime(t.audio_start_time)} ${t.text}`)
      .join('\n');
    navigator.clipboard.writeText(fullTranscript);
    toast.success("Transcript copied to clipboard");
  }, [transcripts]);

  const editTurns = useCallback((change: (t: Transcript) => Transcript) => {
    publish(transcriptsRef.current.map(change));
    for (const [id, turn] of transcriptBufferRef.current) {
      transcriptBufferRef.current.set(id, change(turn));
    }
  }, [publish]);

  const editSpeaker = useCallback((oldName: string, newName: string, merge: boolean) => {
    const from = oldName.trim();
    const to = newName.trim();
    if (!from || !to || from === to) return;
    try {
      const id = activeSpeakerMeeting();
      if (!id) throw new Error('No active meeting');
      setSpeakerMap(persistSpeakerRename(id, from, to));
    } catch {
      toast.error(merge ? 'Could not save speaker merge. Please retry.' : 'Could not save speaker name. Please retry.');
      return;
    }
    editTurns(turn => turn.speaker && splitSpeakerLabel(turn.speaker).includes(from)
      ? editedTurn(turn, replaceSpeakerComponent(turn.speaker, from, to))
      : turn);
    if (merge) toast.success(`Merged "${from}" into "${to}"`);
  }, [editTurns]);

  const renameSpeaker = useCallback((from: string, to: string) => editSpeaker(from, to, false), [editSpeaker]);
  const mergeSpeakers = useCallback((from: string, to: string) => editSpeaker(from, to, true), [editSpeaker]);

  const reassignSegment = useCallback((segmentId: string, newSpeaker: string) => {
    const speaker = newSpeaker.trim();
    if (!segmentId) return;
    try {
      const id = activeSpeakerMeeting();
      const turn = transcriptsRef.current.find(t => t.id === segmentId);
      if (!id || turn?.sequence_id === undefined) throw new Error('No active transcript');
      persistTurnSpeaker(id, turn.sequence_id, speaker);
    } catch { toast.error('Could not save speaker assignment. Please retry.'); return; }
    editTurns(turn => turn.id === segmentId ? editedTurn(turn, speaker) : turn);
  }, [editTurns]);

  const detectedSpeakers = useMemo<DetectedSpeaker[]>(() => {
    const map = new Map<string, { count: number; lastTime?: number }>();
    for (const t of transcripts) {
      const spk = t.speaker?.trim();
      if (!spk) continue;
      const existing = map.get(spk);
      if (existing) {
        existing.count += 1;
        if (t.audio_start_time !== undefined) {
          existing.lastTime = Math.max(existing.lastTime ?? 0, t.audio_start_time);
        }
      } else {
        map.set(spk, {
          count: 1,
          lastTime: t.audio_start_time,
        });
      }
    }

    const colorIndices = speakerColorIndexMap(map.keys());
    return Array.from(map.entries()).map(([name, data]) => ({
      id: name,
      name,
      isUser: isUserSpeaker(name),
      segmentCount: data.count,
      lastSpokeAt: data.lastTime,
      colorIndex: colorIndices.get(speakerKey(name)) ?? 0,
    }));
  }, [transcripts]);

  const retireMeeting = useCallback((meetingId: string) => {
    retiredMeeting.current = meetingId;
    if (meetingId === boundMeeting.current) {
      boundMeeting.current = null;
      setCurrentMeetingId(null);
    }
    if (meetingId === activeSpeakerMeeting()) {
      sessionStorage.removeItem('indexeddb_current_meeting_id');
    }
  }, []);

  const discardRecording = useCallback((recordingId?: string | null) => {
    const id = recordingId ?? boundMeeting.current;
    if (!id) return;
    retireMeeting(id);
    clearSpeakerEdits(id);
    void indexedDBService.deleteMeeting(id).catch(error =>
      console.warn('Could not discard the short recording from recovery:', error));
  }, [retireMeeting]);

  const markMeetingAsSaved = useCallback(async (recordingId?: string | null) => {
    const meetingId = recordingId ?? boundMeeting.current;
    if (!meetingId) return;
    await indexedDBService.markMeetingSaved(meetingId);
    retireMeeting(meetingId);
    clearSpeakerEdits(meetingId);
  }, [retireMeeting]);

  // Recording state also publishes clock ticks. Only wake transcript readers
  // when a line, speaker edit, title or recovery action actually changes.
  const value = useMemo<TranscriptContextType>(() => ({
    transcripts,
    transcriptsRef,
    addTranscript,
    copyTranscript,
    flushBuffer,
    meetingTitle,
    setMeetingTitle,
    clearTranscripts,
    currentMeetingId,
    canCompleteRecording,
    reconcileStoppedRecording,
    discardRecording,
    markMeetingAsSaved,
    detectedSpeakers,
    speakerMap,
    renameSpeaker,
    reassignSegment,
    mergeSpeakers,
  }), [
    transcripts, addTranscript, copyTranscript, flushBuffer, meetingTitle, clearTranscripts,
    currentMeetingId, markMeetingAsSaved, detectedSpeakers, speakerMap, renameSpeaker,
    reassignSegment, mergeSpeakers,
  ]);

  return (
    <TranscriptContext.Provider value={value}>
      {children}
    </TranscriptContext.Provider>
  );
}

export function useTranscripts() {
  const context = useContext(TranscriptContext);
  if (context === undefined) {
    throw new Error('useTranscripts must be used within a TranscriptProvider');
  }
  return context;
}
