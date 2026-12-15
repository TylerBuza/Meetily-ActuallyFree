'use client';

import { useEffect, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { useRecordingState } from '@/contexts/RecordingStateContext';
import { cancelRecordingLaunch, prepareRecordingLaunch } from '@/lib/recording-launch';

/** Only mounted in the main shell after startup and the recording notice. */
export function TrayRecordingStart() {
  const router = useRouter();
  const pathname = usePathname();
  const { canStart: ready } = useRecordingState();
  const gate = useRef({ ready, pathname });

  useEffect(() => {
    // A different route or recording invalidates both a pending navigation
    // and any take still awaiting its IPC reply (even across Stop → idle).
    if (!ready || !gate.current.ready || pathname !== '/') cancelRecordingLaunch();
    gate.current = { ready, pathname };
  }, [ready, pathname]);

  useEffect(() => {
    let disposed = false;
    const take = async () => {
      if (disposed) return;
      const atClick = gate.current;
      const start = prepareRecordingLaunch(href => router.push(href), { tray: true });
      try {
        const requested = await invoke<boolean>('take_tray_recording_start');
        if (requested && !disposed && atClick.ready && atClick === gate.current) start();
      } catch (error) {
        console.error('Could not receive tray recording request:', error);
      }
    };
    // Listen first, then drain a click made while the WebView was loading.
    // The native take is atomic, including when both happen together.
    const subscription = listen('request-recording-start', take);
    void subscription.then(take).catch(error => console.error('Could not listen for tray starts:', error));
    return () => {
      disposed = true;
      cancelRecordingLaunch();
      void subscription.then(stop => stop()).catch(() => undefined);
    };
  }, [router]);
  return null;
}
