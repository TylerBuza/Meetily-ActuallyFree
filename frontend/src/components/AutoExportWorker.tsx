'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { listen } from '@tauri-apps/api/event';
import { toast } from 'sonner';
import { AUTO_EXPORT_CHANGED, createAutoExportRunner, exportFailure } from '@/lib/auto-export';

/** Mounted once above navigation, in the main window only. */
export function AutoExportWorker() {
  const router = useRouter();
  useEffect(() => {
    let disposed = false;
    const notify = (reason: string) => toast.error('Automatic export failed', {
      id: 'auto-export-failed',
      description: exportFailure(reason),
      duration: 15_000,
      action: { label: 'Review', onClick: () => router.push('/settings?section=general#auto-export') },
    });
    const runner = createAutoExportRunner(notify);
    const subscription = listen(AUTO_EXPORT_CHANGED, runner.wake);
    void subscription.then(runner.wake, () => {
      if (!disposed) notify('database');
      return runner.wake();
    });
    window.addEventListener('focus', runner.resume);
    return () => {
      disposed = true;
      runner.stop();
      window.removeEventListener('focus', runner.resume);
      void subscription.then(unlisten => unlisten()).catch(() => {});
    };
  }, [router]);
  return null;
}
