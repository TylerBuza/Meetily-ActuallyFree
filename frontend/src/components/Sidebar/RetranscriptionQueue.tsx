'use client';

import { useState } from 'react';
import Link from 'next/link';
import { ListChecks, ListRestart, Pause, Play, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  finished, statusText, usePostCallJobs, type QueueAction, type RetranscriptionJob,
} from '@/contexts/PostCallJobsContext';
import { cn } from '@/lib/utils';

function JobRow({ job, onOpen }: { job: RetranscriptionJob; onOpen: () => void }) {
  const { control } = usePostCallJobs()!;
  const [busy, setBusy] = useState(false);
  const done = finished(job);
  const paused = job.status === 'paused';
  const canChange = !busy && job.status !== 'saving' && job.status !== 'cancelling';
  const label = job.title || 'Untitled meeting';
  const change = async (action: QueueAction) => {
    setBusy(true);
    try { await control(job.id, action); }
    finally { setBusy(false); }
  };
  return (
    <li className="space-y-1.5 py-3">
      <div className="flex items-start justify-between gap-2">
        <Link
          className="min-w-0 truncate rounded-sm text-[13px] font-semibold hover:text-af-accent hover:underline focus-visible:outline-af-accent"
          href={`/meeting-details?id=${encodeURIComponent(job.meetingId)}${job.postCall ? '&source=recording' : ''}`}
          onClick={onOpen}
          title={label}
        >{label}</Link>
        <span className={cn('shrink-0 text-xs font-medium', job.status === 'failed' ? 'text-af-danger' :
          job.status === 'completed' ? 'text-af-success' : 'text-af-text-2')}>
          {statusText[job.status]}
        </span>
      </div>
      {job.started && !done && (
        <div className="flex items-center gap-2">
          <div role="progressbar" aria-label={`Transcription progress for ${label}`} aria-valuenow={job.progress}
            className="h-1.5 flex-1 overflow-hidden rounded-full bg-af-border">
            <div className="h-full rounded-full bg-af-accent transition-[width]" style={{ width: `${job.progress}%` }} />
          </div>
          <span className="text-xs tabular-nums text-af-text-2">{job.progress}%</span>
        </div>
      )}
      <p className="break-words text-xs text-af-text-2">{job.message}</p>
      {job.warning && <p className="break-words text-xs text-af-warning">{job.warning}</p>}
      <div className="flex justify-end gap-1">
        {done ? (
          <Button size="xs" variant="ghost" disabled={busy} aria-label={`Dismiss ${label}`}
            onClick={() => void change('dismiss')}>Dismiss</Button>
        ) : (
          <>
            <Button size="xs" variant="secondary" disabled={!canChange || job.status === 'pausing'}
              aria-label={`${paused ? 'Resume' : 'Pause'} retranscription for ${label}`}
              onClick={() => void change(paused ? 'resume' : 'pause')}>
              {paused ? <Play /> : <Pause />} {paused ? 'Resume' : 'Pause'}
            </Button>
            <Button size="xs" variant="danger-ghost" disabled={!canChange}
              aria-label={`Cancel retranscription for ${label}`} onClick={() => void change('cancel')}>
              <X /> {job.status === 'cancelling' ? 'Cancelling…' : 'Cancel'}
            </Button>
          </>
        )}
      </div>
    </li>
  );
}

/** A nonmodal popover below New recording keeps capture available even with
 * several long jobs. The same control is available on the collapsed rail. */
export function RetranscriptionQueue({ expanded }: { expanded: boolean }) {
  const jobs = usePostCallJobs();
  const [open, setOpen] = useState(false);
  const snapshot = jobs?.snapshot;
  if (!jobs || (!snapshot?.jobs.length && !jobs.error)) return null;
  const pending = snapshot?.jobs.filter(row => !finished(row)) ?? [];
  const history = snapshot?.jobs.filter(finished).reverse() ?? [];
  const active = pending.find(row => ['running', 'saving', 'pausing', 'cancelling'].includes(row.status));
  const paused = pending.filter(row => row.status === 'paused');
  const full = snapshot && paused.filter(row => row.started).length >= snapshot.residentLimit;
  const failed = history.some(row => row.status === 'failed' || row.warning);
  const summary = active ? `${statusText[active.status]} · ${active.progress}%` :
    !pending.length ? (failed ? 'Needs attention' : 'Finished') :
    paused.length === pending.length || full ? 'Paused' :
    snapshot?.recording ? 'Waiting for recording' : 'Queued';
  const Icon = !pending.length ? ListChecks : paused.length === pending.length ? Pause : ListRestart;
  const label = `Transcription queue · ${pending.length} pending · ${summary}`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={label} title={label}
          className="flex min-h-9 w-full items-center overflow-hidden rounded-lg bg-af-panel-2 text-af-text-2 transition-colors hover:bg-af-hover hover:text-af-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent/60">
          <span className="relative flex h-9 w-9 shrink-0 items-center justify-center">
            <Icon className={cn('size-4', failed || jobs.error ? 'text-af-warning' : 'text-af-accent')} />
            {!expanded && pending.length > 0 && <span className="absolute right-0 top-0 rounded-full bg-af-accent px-1 text-[10px] text-af-on-accent">{pending.length}</span>}
          </span>
          {expanded && <span className="min-w-0 flex-1 py-1.5 pr-2 text-left">
            <span className="flex items-center justify-between gap-1 text-xs font-semibold">
              <span className="truncate">Transcription queue</span>
              {pending.length > 0 && <span className="tabular-nums">{pending.length}</span>}
            </span>
            <span className="block truncate text-xs text-af-text-3">{jobs.error ? 'Retry connection' : summary}</span>
          </span>}
        </button>
      </PopoverTrigger>
      <PopoverContent side="right" align="start" collisionPadding={12} aria-label="Transcription queue"
        className="flex max-h-[min(80vh,var(--radix-popover-content-available-height))] w-[min(23rem,calc(100vw-2rem))] flex-col gap-2 p-4">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Transcription queue</h2>
          {snapshot && <span className="text-xs tabular-nums text-af-text-3">{pending.length} / {snapshot.capacity} pending</span>}
        </div>
        {jobs.error && <div role="alert" className="flex items-center justify-between text-xs text-af-danger">
          {jobs.error}<Button size="xs" variant="ghost" onClick={() => void jobs.refresh()}>Retry</Button>
        </div>}
        {snapshot?.recording && pending.length > 0 &&
          <p className="text-xs text-af-text-2">Recording takes priority. Work resumes after Stop unless you paused it.</p>}
        {full && pending.length > paused.length && <p className="text-xs text-af-warning">
          Resume or cancel a paused meeting to free space for the next one.
        </p>}
        <ol className="min-h-0 divide-y divide-af-border overflow-y-auto">
          {[...pending, ...history].map(job => <JobRow key={job.id} job={job} onOpen={() => setOpen(false)} />)}
        </ol>
        <p className="border-t border-af-border pt-2 text-xs leading-relaxed text-af-text-3">
          Closing the window keeps the queue running in the tray. Quitting clears unfinished work. Saved transcripts stay on this device.
        </p>
      </PopoverContent>
    </Popover>
  );
}
