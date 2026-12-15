import { invoke } from '@tauri-apps/api/core';

export type SummaryStatus = 'checking' | 'idle' | 'processing' | 'summarizing' | 'regenerating' | 'completed' | 'error';

export interface SummarySnapshot {
  meeting_id: string;
  process_id: string | null;
  status: string;
  data?: unknown;
  error?: string | null;
  userEdited?: boolean;
  /** Only issued for a completed, unedited result awaiting extraction. */
  actionVersion?: string | null;
}

/** A view owns only its status reads. Native code owns the run across navigation. */
export function watchSummary(
  meetingId: string,
  update: (snapshot: SummarySnapshot, pending: boolean) => void,
  unavailable: () => void,
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let settled = false;
  let reading = false;
  let refreshRequested = false;
  let failures = 0;

  const refresh = async () => {
    if (disposed || settled) return;
    clearTimeout(timer);
    if (reading) {
      refreshRequested = true;
      return;
    }
    reading = true;
    refreshRequested = false;
    let snapshot: SummarySnapshot;
    try {
      snapshot = await invoke<SummarySnapshot>('api_get_summary', { meetingId });
      if (snapshot?.meeting_id !== meetingId || typeof snapshot.status !== 'string') {
        throw new Error('Invalid summary status');
      }
    } catch {
      if (disposed) return;
      reading = false;
      if (++failures < 3) timer = setTimeout(refresh, 5000);
      else unavailable();
      return;
    }
    reading = false;
    failures = 0;
    if (disposed) return;
    const status = snapshot.status.toLowerCase();
    const pending = ['pending', 'processing', 'summarizing'].includes(status);
    const hasId = typeof snapshot.process_id === 'string' && !!snapshot.process_id.trim();
    if (pending ? !hasId : !['completed', 'failed', 'error', 'cancelled', 'idle'].includes(status)) {
      unavailable();
      return;
    }
    settled = !pending;
    update({ ...snapshot, status }, pending);
    // Never infer a job deadline from poll count. Coalesce progress events
    // arriving during a read; a terminal snapshot needs no further polling.
    if (pending && !disposed) timer = setTimeout(refresh, refreshRequested ? 0 : 5000);
  };

  void refresh();
  return {
    get settled() { return settled; },
    refresh,
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  };
}
