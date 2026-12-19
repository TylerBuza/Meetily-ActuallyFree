'use client';

import { useEffect, useRef, useState } from 'react';
import {
  completionKey, PostCallJobsProvider, savePostCallMarker, useMeetingJobs, usePostCallJobs, type PostCallView,
} from '@/contexts/PostCallJobsContext';
import { PostCallProcessingWorker } from './PostCallProcessingWorker';
import { PostCallHandoffCard } from '@/components/PostCallHandoffCard';
import { Button } from '@/components/ui/button';

/** The only page allowed to refresh or open its summary gate is the page for
 * the job's meeting. A new page gets a new lifetime even on a query-only route
 * change. Native ASR and speaker identification continue without this view. */
export function PostCallProcessingDialog(props: PostCallView) {
  const jobs = usePostCallJobs();
  const view = <MeetingJobView key={props.meetingId} {...props} />;
  return jobs ? view : <PostCallJobsProvider>{view}</PostCallJobsProvider>;
}

function MeetingJobView(props: PostCallView) {
  const jobs = usePostCallJobs()!;
  const { meetingId, enabled } = props;
  const latest = useRef(props);
  latest.current = props;
  const completed = useRef<number | null>(null);
  const [, setKept] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(0);
  const [refreshError, setRefreshError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { idle, admitting, previous, attempt: admission, resolved, commitRevision: version } = useMeetingJobs(meetingId);
  // Refresh once when the transcript commits and once when labels commit.
  useEffect(() => {
    let current = true;
    setRefreshError(false);
    if (version) {
      void (async () => {
        try {
          await latest.current.onRefetchTranscripts?.();
          if (current) setLoaded(version);
        } catch {
          if (current) setRefreshError(true);
        }
      })();
    }
    return () => { current = false; };
  }, [version, attempt]);

  const ready = idle && !admitting && resolved && loaded === version;
  useEffect(() => {
    if (!resolved) completed.current = null;
    if (!ready || completed.current === version) return;
    completed.current = version;
    latest.current.onComplete(version);
  }, [ready, resolved, version]);

  if (!jobs.snapshot) {
    return enabled && jobs.error ? (
      <PostCallHandoffCard title="Transcription queue unavailable" detail={jobs.error}>
        <Button size="sm" onClick={() => void jobs.refresh()}>Retry connection</Button>
      </PostCallHandoffCard>
    ) : null;
  }
  if (!idle) return null;
  if (version && loaded !== version) {
    return refreshError ? (
      <PostCallHandoffCard title="Transcript saved" detail="The meeting view could not be refreshed.">
        <Button size="sm" onClick={() => setAttempt(n => n + 1)}>Retry refresh</Button>
      </PostCallHandoffCard>
    ) : null;
  }
  if (!enabled || resolved) return null;
  return <PostCallProcessingWorker
    meetingId={meetingId}
    meetingFolderPath={props.meetingFolderPath}
    previous={previous}
    keep={() => {
      const marker = `kept:${admission}`;
      savePostCallMarker(completionKey(meetingId), marker);
      setKept(marker);
    }}
  />;
}
