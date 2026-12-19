import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { toast } from 'sonner';
import { LABS_CHANGED_EVENT, loadLabsPreferences } from '@/lib/labs';
import {
  AUTOMATION_CHANGED_EVENT, automatedRecording, endAutomatedRecording, type AutomatedCall,
} from '@/lib/meeting-automation';
import { launchRecording, prepareRecordingLaunch, requestRecordingStop } from '@/lib/recording-launch';

type Detection = AutomatedCall & { notify: boolean; active_media: boolean };

// One main shell owns polling. Never wait behind a previous shell's IPC to
// suspend or resume. If the commands cross, reassert the latest intent on
// completion. The native watch preserves the alerted call across both writes.
let pollingOwner: symbol | null = null;
async function syncPolling() {
  let requested: boolean;
  do {
    requested = pollingOwner !== null;
    await invoke(requested ? 'start_meeting_detection' : 'stop_meeting_detection');
  } while (requested !== (pollingOwner !== null));
}

async function isRecording() {
  const state = await invoke<{ is_recording?: boolean }>('get_recording_state');
  if (typeof state?.is_recording !== 'boolean') throw new Error('Missing recorder state');
  return state.is_recording;
}

/** Main shell only. A prompt or notification click is always a manual start. */
export function listenForMeetings(navigate: (href: string) => void) {
  let disposed = false;
  // Snapshot once per automatic Stop. Replacing an owner, even with another
  // call in the same app, invalidates the pending state read and navigation.
  let stopping: AutomatedCall | null = null;
  const ownerChanged = () => { stopping = null; };
  let pending: { process: string; controller: AbortController } | null = null;
  const enabled = () => loadLabsPreferences().meetingAutomation;
  const cancelPending = () => {
    pending?.controller.abort();
    pending = null;
  };
  const onPreferencesChanged = () => {
    if (!enabled()) {
      cancelPending();
      endAutomatedRecording();
    }
  };
  const startManually = () => {
    if (!disposed) launchRecording(navigate);
  };
  const stateUnavailable = () => {
    if (!disposed) toast.error('Could not verify recording status. Check the recorder.');
  };

  const detected = listen<Detection>('meeting-detected', ({ payload }) => {
    if (disposed) return;
    const { app, process, active_media, notify } = payload;
    if (active_media === true && enabled()) {
      if (pending?.process === process) return;
      cancelPending();
      const controller = new AbortController();
      pending = { process, controller };
      const start = prepareRecordingLaunch(navigate, { call: { app, process }, signal: controller.signal });
      void isRecording().then(recording => {
        if (!recording && enabled()) start();
      }).catch(() => {
        if (!controller.signal.aborted) stateUnavailable();
      });
      return;
    }

    const title = app === 'Browser meeting' ? 'Browser meeting detected' : `${app} meeting detected`;
    if (notify) {
      void invoke('show_simple_notification', {
        notificationType: 'MeetingDetected', title, body: 'Start recording this meeting now?',
      }).catch(() => {});
    }
    toast(title, {
      description: 'Record with your current audio settings.',
      duration: 20000,
      action: { label: 'Start recording', onClick: startManually },
    });
  });

  const ended = listen<AutomatedCall>('meeting-ended', ({ payload }) => {
    if (disposed) return;
    if (pending?.process === payload.process) cancelPending();
    const call = automatedRecording();
    if (stopping || !call || call.process !== payload.process || !enabled()) return;
    stopping = call;
    const stillOwned = () => !disposed && stopping === call && enabled()
      && automatedRecording()?.process === call.process;
    void isRecording().then(recording => {
      if (!stillOwned()) return;
      if (!recording) {
        endAutomatedRecording();
        return;
      }
      toast(`${call.app} call ended`, { description: 'Meeting automation is stopping and saving the recording.' });
      requestRecordingStop(navigate, stillOwned);
    }).catch(() => {
      if (stopping !== call) return;
      stopping = null;
      stateUnavailable();
    });
  });
  const notification = listen('start-recording-from-notification', startManually);
  window.addEventListener(LABS_CHANGED_EVENT, onPreferencesChanged);
  window.addEventListener(AUTOMATION_CHANGED_EVENT, ownerChanged);

  // Native detection emits once per call, including a call already underway.
  // Register all listeners before allowing the first scan after a cold start.
  const listeners = [detected, ended, notification];
  const owner = Symbol();
  void Promise.all(listeners).then(() => {
    if (disposed) return;
    pollingOwner = owner;
    return syncPolling();
  }).catch(() => {
    if (!disposed) toast.error('Meeting detection could not start.');
  });
  return () => {
    disposed = true;
    cancelPending();
    // React can replace the shell without a native page-load event. Suspend
    // scans before unlistening; Rust keeps an already alerted call pinned.
    if (pollingOwner === owner) {
      pollingOwner = null;
      void syncPolling().catch(() => console.warn('Could not suspend meeting detection.'));
    }
    window.removeEventListener(LABS_CHANGED_EVENT, onPreferencesChanged);
    window.removeEventListener(AUTOMATION_CHANGED_EVENT, ownerChanged);
    for (const listener of listeners) void listener.then(stop => stop()).catch(() => {});
  };
}
