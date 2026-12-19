import { invoke } from '@tauri-apps/api/core';
import type { ExportFormat } from './exportSummary';
import type { ExportableMeeting } from './meeting-export';
import type { ExportTurn } from './meeting-export-content';

export const AUTO_EXPORT_CHANGED = 'auto-export-changed';

export interface AutoExportSettings {
  version: number;
  enabled: boolean;
  folder: string | null;
  format: ExportFormat;
  pattern: string;
  pending: number;
  failed: number;
  failure: string | null;
  failedMeeting: string | null;
  failedFile: string | null;
}

export interface AutoExportJob {
  ticket: string;
  format: ExportFormat;
  meeting: ExportableMeeting;
  summary: unknown;
  transcripts: ExportTurn[];
}

export type RenderResult = { bytes: Uint8Array } | { error: 'unsupported' | 'render' | 'read' | 'too_large' };
type Outcome = { state: 'saved' | 'superseded' } | { state: 'failed'; reason: string };
type Next = { state: 'idle' } | { state: 'ready'; job: AutoExportJob } | Outcome;

export function exportFailure(reason: unknown): string {
  switch (reason) {
    case 'folder': return 'The folder is unavailable or has changed. Reconnect it or choose it again.';
    case 'selection': return 'Choose the destination folder again.';
    case 'pattern': return 'Check the filename pattern.';
    case 'conflict': return 'The file changed outside Meetily. Move it aside before retrying. Your copy was left intact.';
    case 'write': return 'Check write access, free space and whether the file is open in another app.';
    case 'too_large': return 'This meeting exceeds the automatic export size limit. Use Export from the meeting.';
    case 'unsupported': return 'This format cannot display every character. Choose Markdown or text.';
    case 'render': return 'Could not create the document. Retry or choose a different format.';
    case 'read': return 'Could not read the saved meeting. Check the transcript and summary before retrying.';
    default: return 'Could not complete automatic export. Check Settings → General and retry.';
  }
}

function renderInWorker(job: AutoExportJob, signal: AbortSignal): Promise<RenderResult> {
  return new Promise((resolve) => {
    const worker = new Worker(new URL('./auto-export.worker.ts', import.meta.url));
    const finish = (result: RenderResult) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      worker.terminate();
      resolve(result);
    };
    const stop = () => finish({ error: 'render' });
    const timer = setTimeout(stop, 90_000);
    signal.addEventListener('abort', stop, { once: true });
    worker.onerror = worker.onmessageerror = stop;
    worker.onmessage = ({ data }: MessageEvent<RenderResult>) => finish(data);
    try {
      worker.postMessage(job);
    } catch {
      stop();
    }
  });
}

/** One render at a time. Notifications coalesce into one more read, including
 * a save racing the final empty reply. SQLite retains jobs across page reloads. */
export function createAutoExportRunner(onFailure: (reason: string) => void, render = renderInWorker) {
  const controller = new AbortController();
  const { signal } = controller;
  let running = false;
  let requested = false;
  let recover = true;

  const wake = async () => {
    if (signal.aborted) return;
    requested = true;
    if (running) return;
    running = true;
    try {
      while (requested && !signal.aborted) {
        requested = false;
        const claim = { recover };
        recover = false;
        const next = await invoke<Next>('api_next_auto_export', claim);
        if (signal.aborted || next.state === 'idle') continue;
        let outcome: Outcome;
        if (next.state === 'ready') {
          const { job } = next;
          const result = await render(job, signal).catch((): RenderResult => ({ error: 'render' }));
          if (signal.aborted) return;
          const headers: Record<string, string> = { 'x-meetily-ticket': job.ticket };
          if ('error' in result) headers['x-meetily-error'] = result.error;
          try {
            outcome = await invoke<Outcome>('api_finish_auto_export',
              'bytes' in result ? result.bytes : new Uint8Array(), { headers });
          } catch {
            // A rejected binary transfer must not strand the single claim.
            // Never resend the document. If the write already committed, the
            // native ticket has been consumed and this small reply is ignored.
            outcome = await invoke<Outcome>('api_finish_auto_export', {}, {
              headers: { 'x-meetily-ticket': job.ticket, 'x-meetily-error': 'render' },
            });
          }
        } else {
          outcome = next;
        }
        if (!signal.aborted && outcome.state === 'failed') onFailure(outcome.reason);
        // The native claim excludes failures until Retry or a new source save.
        requested = true;
      }
    } catch {
      if (!signal.aborted) onFailure('database');
    } finally {
      running = false;
    }
  };
  const resume = () => {
    // A lost IPC response can leave a claim native-side. Only a new page or
    // an idle focus can reclaim it; the claim's own wakeup must never do so.
    if (!running) recover = true;
    return wake();
  };
  return { wake, resume, stop: () => controller.abort() };
}
