'use client';

import React, { useEffect, useRef } from 'react';
import { listen } from '@tauri-apps/api/event';
import { useRecordingStop } from '@/hooks/useRecordingStop';
import { toast } from 'sonner';
import { PostCallJobsProvider } from './PostCallJobsContext';

/**
 * RecordingPostProcessingProvider
 *
 * This provider handles post-processing when recording stops from any source:
 * - Tray menu stop
 * - Global keyboard shortcut
 * - Overlay stop button
 * - Main UI stop button
 *
 * It listens for the 'recording-stop-complete' event from Rust backend
 * and triggers the full post-processing flow (save to database, navigate, analytics)
 * regardless of which page the user is currently on.
 */
export function RecordingPostProcessingProvider({ children }: { children: React.ReactNode }) {
  const { handleRecordingStop } = useRecordingStop();
  const handleRecordingStopRef = useRef(handleRecordingStop);
  const lastCompletionFolder = useRef<string | null>(null);

  // Keep the native listener mounted for the provider's full lifetime. The stop
  // handler closes over live recording state and can change every render, but a
  // one-shot Tauri event must never fall into an unsubscribe/resubscribe gap.
  useEffect(() => {
    handleRecordingStopRef.current = handleRecordingStop;
  });

  useEffect(() => {
    let unlistenFn: (() => void) | undefined;
    let disposed = false;

    const setupListener = async () => {
      try {
        // Listen for recording-stop-complete event from Rust
        const unlisten = await listen<{
          call_api: boolean;
          folder_path?: string | null;
          meeting_name?: string | null;
          audio_save_error?: string | null;
        }>('recording-stop-complete', (event) => {
          console.log('[RecordingPostProcessing] Received recording-stop-complete event:', event.payload);

          const { call_api, folder_path, meeting_name, audio_save_error } = event.payload;
          // Native allocates a unique folder per take. Ignore a replay even
          // after returning to idle, before it can restore consumed metadata.
          // A missing folder cannot identify a take; still allow its save.
          if (folder_path && folder_path === lastCompletionFolder.current) return;
          if (folder_path) lastCompletionFolder.current = folder_path;
          if (audio_save_error) {
            toast.error('Some or all meeting audio could not be saved. The transcript will still be kept.', {
              description: audio_save_error,
              duration: 10000,
            });
          }
          if (folder_path) {
            sessionStorage.setItem('last_recording_folder_path', folder_path);
          } else {
            sessionStorage.removeItem('last_recording_folder_path');
          }
          if (meeting_name) {
            sessionStorage.setItem('last_recording_meeting_name', meeting_name);
          } else {
            sessionStorage.removeItem('last_recording_meeting_name');
          }
          void handleRecordingStopRef.current(call_api);
        });

        // StrictMode can clean up an effect before the asynchronous registration
        // resolves. Dispose that late listener rather than leaking a duplicate.
        if (disposed) {
          unlisten();
          return;
        }
        unlistenFn = unlisten;

        console.log('[RecordingPostProcessing] Event listener set up successfully');
      } catch (error) {
        console.error('[RecordingPostProcessing] Failed to set up event listener:', error);
      }
    };

    setupListener();

    return () => {
      disposed = true;
      if (unlistenFn) {
        console.log('[RecordingPostProcessing] Cleaning up event listener');
        unlistenFn();
      }
    };
  }, []);

  useEffect(() => {
    const unlisteners: Array<() => void> = [];
    let disposed = false;
    const register = (listener: Promise<() => void>) => {
      void listener.then(unlisten => {
        if (disposed) unlisten();
        else unlisteners.push(unlisten);
      }).catch(error => console.error('[RecordingPostProcessing] Failed to listen for recording errors:', error));
    };

    register(listen<string>('recording-error', (event) => {
      toast.error(event.payload || 'Recording stopped because audio capture failed.', {
        duration: 10000,
      });
    }));
    // Worker verification runs before the save handoff. A gap warrants a
    // warning, not another Stop or suppression of the remaining transcript.
    register(listen('transcript-chunk-loss-detected', () => {
      toast.error('The transcript may be incomplete', {
        description: 'Some speech could not be processed. Review the recording if audio is available.',
        duration: 10000,
      });
    }));

    return () => {
      disposed = true;
      unlisteners.forEach(unlisten => unlisten());
    };
  }, []);

  return <PostCallJobsProvider>{children}</PostCallJobsProvider>;
}
