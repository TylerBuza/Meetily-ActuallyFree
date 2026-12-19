'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { toast } from 'sonner';
import { announceChange } from '@/lib/workspace-api';

export interface PostCallView {
  meetingId: string;
  meetingFolderPath?: string | null;
  enabled: boolean;
  onRefetchTranscripts?: () => Promise<void>;
  onComplete: (commitRevision: number) => void;
}

export interface RetranscriptionJob {
  id: string;
  admittedRevision: number;
  meetingId: string;
  title: string;
  postCall: boolean;
  started: boolean;
  status: 'queued' | 'running' | 'pausing' | 'paused' | 'waitingForRecording' |
    'cancelling' | 'saving' | 'cancelled' | 'failed' | 'completed';
  progress: number;
  message: string;
  transcriptSaved: boolean;
  commitRevision: number;
  warning: string | null;
}

export interface QueueSnapshot {
  revision: number;
  recording: boolean;
  capacity: number;
  residentLimit: number;
  jobs: RetranscriptionJob[];
}

interface Request {
  meetingFolderPath: string;
  model: string | null;
  provider: string | null;
  language: string | null;
  vocabularyTerms?: string | null;
  vocabularyScope?: 'meeting' | 'global';
  postCall?: { engine: string; numSpeakers: number | null; speakersOnly: boolean };
}

export type QueueAction = 'pause' | 'resume' | 'cancel' | 'dismiss';
export const finished = (job: RetranscriptionJob) =>
  job.status === 'cancelled' || job.status === 'failed' || job.status === 'completed';

export const statusText: Record<RetranscriptionJob['status'], string> = {
  queued: 'Queued', running: 'Processing', pausing: 'Pausing…', paused: 'Paused',
  waitingForRecording: 'Waiting for recording', cancelling: 'Cancelling…', saving: 'Saving…',
  cancelled: 'Cancelled', failed: 'Failed', completed: 'Completed',
};

export const completionKey = (meetingId: string) => `post-call-processing:${meetingId}`;

// Storage denial or a full WebView quota must never turn an accepted native
// job into an admission error. Keep just the affected choices in this window.
const unsavedMarkers = new Map<string, string>();
export function postCallMarker(key: string) {
  if (unsavedMarkers.has(key)) return unsavedMarkers.get(key);
  try {
    return typeof window === 'undefined' ? null : sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

export function savePostCallMarker(key: string, value: string) {
  try {
    sessionStorage.setItem(key, value);
    unsavedMarkers.delete(key);
  } catch {
    unsavedMarkers.set(key, value);
  }
}

// The queue keeps a bounded history. A dismissed attempt may reveal an older
// failure, so remember which choice belongs to the newest admission. Only the
// stage and sequence number are needed, never transcript text or error details.
function readChoice(meetingId: string) {
  const value = postCallMarker(completionKey(meetingId));
  const [stage, revision] = (value ?? '').split(':');
  return { stage, revision: Number(revision) || 0 };
}

/** Remember the newest commit this mounted page has seen. Dismissing a
 * history item cannot acknowledge an outstanding or failed refresh. */
export function useMeetingJobs(meetingId: string) {
  const jobs = usePostCallJobs();
  const snapshot = jobs?.snapshot;
  const rows = snapshot?.jobs.filter(row => row.meetingId === meetingId) ?? [];
  const processing = rows.find(row => !finished(row));
  const revision = rows.reduce((latest, row) => Math.max(latest, row.commitRevision), 0);
  const newest = useRef({ meetingId, revision });
  if (newest.current.meetingId !== meetingId || newest.current.revision < revision) {
    newest.current = { meetingId, revision };
  }
  const choice = readChoice(meetingId);
  const postCall = rows.find(row => row.postCall && row.admittedRevision === choice.revision);
  return {
    idle: !!snapshot && !snapshot.recording && !processing,
    admitting: !!jobs?.admitting.has(meetingId),
    resolved: choice.stage === 'completed' || choice.stage === 'kept',
    attempt: choice.revision,
    previous: postCall ?? (choice.stage === 'speakers' ? {
      transcriptSaved: true, message: 'Your transcript was saved. You can retry speaker identification.',
    } : undefined),
    commitRevision: newest.current.revision,
  };
}

interface Jobs {
  snapshot: QueueSnapshot | null;
  error: string | null;
  admitting: ReadonlySet<string>;
  refresh: () => Promise<void>;
  enqueue: (meetingId: string, request: Request | (() => Promise<Request>)) => Promise<string>;
  control: (jobId: string, action: QueueAction) => Promise<void>;
}
const Context = createContext<Jobs | null>(null);
export const usePostCallJobs = () => useContext(Context);

/** The main window observes native work. Unmounting never cancels a job.
 * Every response/event carries the same monotonic native revision so even a
 * fast completion can overtake its enqueue response without losing state. */
export function PostCallJobsProvider({ children }: { children: React.ReactNode }) {
  const latest = useRef<QueueSnapshot | null>(null);
  // A model lookup and an admission can outlive the meeting page. Returning
  // before the native reply must not offer Keep or a second submission.
  const pending = useRef(new Set<string>());
  const [admitting, setAdmitting] = useState<ReadonlySet<string>>(new Set());
  const [snapshot, setSnapshot] = useState<QueueSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const accept = useCallback((next: QueueSnapshot) => {
    const previous = latest.current;
    if (previous && previous.revision >= next.revision) return;
    latest.current = next;
    setSnapshot(next);
    // A fast attempt can go from admission to failure between snapshots.
    // Reconcile the newest attempt per meeting, even on a WebView reload.
    const postCalls = new Map<string, RetranscriptionJob>();
    for (const job of next.jobs) {
      if (job.postCall) postCalls.set(job.meetingId, job);
    }
    for (const [meetingId, job] of postCalls) {
      const key = completionKey(meetingId);
      const old = previous?.jobs.find(row => row.id === job.id);
      if (old && old.status === job.status && old.transcriptSaved === job.transcriptSaved) continue;
      const choice = readChoice(meetingId);
      if (choice.revision > job.admittedRevision ||
        (choice.revision === job.admittedRevision && choice.stage === 'kept')) continue;
      const stage = job.status === 'completed' ? 'completed' : job.transcriptSaved ? 'speakers' : 'processing';
      savePostCallMarker(key, `${stage}:${job.admittedRevision}`);
    }
    for (const job of next.jobs) {
      const old = previous?.jobs.find(row => row.id === job.id);
      if (!finished(job)) continue;
      // Rehydrating the history on a WebView reload should be quiet.
      if (!previous || (old && finished(old))) continue;
      if (job.commitRevision > 0) announceChange('people');
      if (job.status === 'failed') toast.error(job.title, { description: job.message });
      else if (job.warning) toast.info(job.title, { description: job.warning });
      else if (job.status === 'completed') toast.success(job.title, { description: job.message });
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      accept(await invoke<QueueSnapshot>('retranscription_queue'));
      setError(null);
    } catch {
      setError('Could not refresh the transcription queue.');
    }
  }, [accept]);

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    let fallback: ReturnType<typeof setInterval> | undefined;
    // Subscribe before reading. A focus refresh also covers a suspended window
    // whose event delivery was interrupted while the app was in the tray.
    void listen<QueueSnapshot>('retranscription-queue', ({ payload }) => {
      if (!disposed) {
        accept(payload);
        setError(null);
      }
    }).then(unlisten => {
      if (disposed) return unlisten();
      stop = unlisten;
      void refresh();
    }).catch(() => {
      if (disposed) return;
      void refresh();
      fallback = setInterval(() => void refresh(), 5000);
    });
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      stop?.();
      if (fallback) clearInterval(fallback);
      window.removeEventListener('focus', refresh);
    };
  }, [accept, refresh]);

  const enqueue = useCallback<Jobs['enqueue']>(async (meetingId, request) => {
    if (pending.current.has(meetingId)) throw new Error('This meeting is already being added.');
    pending.current.add(meetingId);
    setAdmitting(new Set(pending.current));
    try {
      const options = typeof request === 'function' ? await request() : request;
      const result = await invoke<{ jobId: string; queue: QueueSnapshot }>(
        'start_retranscription_command', { ...options, meetingId },
      );
      accept(result.queue);
      return result.jobId;
    } catch (cause) {
      void refresh();
      throw cause;
    } finally {
      pending.current.delete(meetingId);
      setAdmitting(new Set(pending.current));
    }
  }, [accept, refresh]);

  const control = useCallback(async (jobId: string, action: QueueAction) => {
    try {
      accept(await invoke<QueueSnapshot>('control_retranscription', { jobId, action }));
    } catch (cause) {
      toast.error('Could not update the queue', { description: String(cause) });
      void refresh();
    }
  }, [accept, refresh]);
  const value = useMemo(() => ({ snapshot, error, admitting, refresh, enqueue, control }),
    [snapshot, error, admitting, refresh, enqueue, control]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}
