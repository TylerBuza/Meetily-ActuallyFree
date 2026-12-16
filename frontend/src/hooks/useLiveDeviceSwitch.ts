import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { toast } from 'sonner';
import type { SelectedDevices } from '@/components/DeviceSelection';
import { deviceDisplayName, toDeviceOptionValue } from '@/lib/audio-devices';
import { patchRecordingPreferences } from '@/lib/recording-preferences';

type Lane = 'Microphone' | 'SystemAudio';
type OutputSwitch = {
  session_id: number;
  attempt_id: number;
  device_name: string;
  restoring: boolean;
  status: 'pending' | 'confirmed' | 'failed';
};
type Snapshot = {
  session_id: number | null;
  last_request_id: number;
  output_switch: OutputSwitch | null;
};

// Both counters are native and monotonic. While the initial read is in
// flight, keep one observation; a late pending event cannot undo a result.
function newestOutput(a: OutputSwitch | null, b: OutputSwitch | null) {
  if (!a || !b) return a ?? b;
  if (a.session_id !== b.session_id) return a.session_id > b.session_id ? a : b;
  if (a.attempt_id !== b.attempt_id) return a.attempt_id > b.attempt_id ? a : b;
  return a.status === 'pending' ? b : a;
}

const OUTPUT_RECEIPT = 'recording-output-reconciled';

// ConfigProvider outlives the recorder page. A confirmation while viewing a
// different meeting still owns the preference; a failed output stays visible
// when returning. A new WebView can recover the native attempt from a snapshot.
export function useLiveDeviceSwitch(
  live: boolean,
  setDevices: Dispatch<SetStateAction<Partial<SelectedDevices>>>,
) {
  const [output, setOutput] = useState<OutputSwitch | null>(null);
  const owner = useRef<{
    select: (lane: Lane, value: string) => Promise<void>;
    retire: () => void;
  } | null>(null);

  const save = useCallback((lane: Lane, value: string | null, persisted?: () => void) => {
    const mic = lane === 'Microphone';
    setDevices(previous => mic ? { ...previous, micDevice: value } : { ...previous, systemDevice: value });
    void patchRecordingPreferences(mic ? { preferred_mic_device: value } : { preferred_system_device: value })
      .then(persisted)
      .catch(error => toast.error('Could not save the audio device', { description: String(error) }));
  }, [setDevices]);

  useEffect(() => {
    setOutput(null);
    if (!live) return;
    let retired = false;
    let session: number | null = null;
    let next = 0;
    const latest = { Microphone: 0, SystemAudio: 0 };
    let current: OutputSwitch | null = null;
    let early: OutputSwitch | null = null;
    let stoppedThrough = 0;
    let deferred: OutputSwitch | null = null;
    const retire = () => {
      if (retired) return;
      retired = true;
      setOutput(null);
    };

    // Command replies and notifications race. The first terminal observation
    // wins, including when it precedes the command's 'pending' reply.
    const observe = (change: OutputSwitch) => {
      if (retired || session !== change.session_id) return;
      if (change.attempt_id < latest.SystemAudio) {
        // A lookup can still reject without replacing the old stream.
        if (change.status !== 'pending') deferred = newestOutput(deferred, change);
        return;
      }
      if (current?.attempt_id === change.attempt_id &&
        (current.status !== 'pending' || change.status === 'pending')) return;
      latest.SystemAudio = change.attempt_id;
      next = Math.max(next, change.attempt_id);
      current = change;
      setOutput(change);
      if (change.status === 'pending' || (change.status === 'confirmed' && change.restoring)) return;

      // Repaint a recovered result even if a prior WebView handled it. Keep
      // one receipt across reloads; a failed write must be retried on reload.
      const receipt = `${change.session_id}:${change.attempt_id}`;
      try {
        if (window.sessionStorage.getItem(OUTPUT_RECEIPT) === receipt) return;
      } catch { /* Current-owner deduplication still works without storage. */ }
      const remember = () => {
        if (retired || current !== change) return;
        try { window.sessionStorage.setItem(OUTPUT_RECEIPT, receipt); } catch { /* storage unavailable */ }
      };
      if (change.status === 'failed') {
        const title = 'System audio is not being captured';
        const body = 'Open the recorder to retry or choose another device in Output settings.';
        toast.error(title, { description: body });
        // Compact mode hides this WebView. A stale warning may focus it but
        // must never offer or request a new recording.
        void invoke('show_simple_notification', { notificationType: 'RecordingWarning', title, body }).catch(() => {});
        remember();
      } else {
        save('SystemAudio', toDeviceOptionValue({ name: change.device_name, device_type: 'Output' }), remember);
      }
    };

    const listeners = [
      listen<OutputSwitch>('recording-output-changed', ({ payload }) => {
        if (session === null) early = newestOutput(early, payload);
        else observe(payload);
      }),
      listen<{ stage: string; session_id?: number }>('recording-shutdown-progress', ({ payload }) => {
        if (payload.stage !== 'stopping_audio' || !payload.session_id) return;
        stoppedThrough = Math.max(stoppedThrough, payload.session_id);
        if (session !== null && session <= stoppedThrough) retire();
      }),
    ];
    const ready = Promise.all(listeners).then(async () => {
      const snapshot = await invoke<Snapshot>('get_reconnection_status');
      if (retired || !snapshot?.session_id) return;
      if (snapshot.session_id <= stoppedThrough) return retire();
      session = snapshot.session_id;
      next = snapshot.last_request_id;
      const change = newestOutput(early, snapshot.output_switch);
      if (change) observe(change);
    }).catch(error => console.error('Could not load live device state:', error));

    const rejected = async (lane: Lane, request: number, error: unknown) => {
      // Native Stop can take the manager before its progress event arrives.
      const snapshot = await invoke<Snapshot>('get_reconnection_status').catch(() => null);
      if (retired || latest[lane] !== request) return;
      if (snapshot && snapshot.session_id !== session) return retire();
      toast.error(lane === 'Microphone' ? 'Could not switch microphone' : 'Could not switch system audio',
        { description: String(error) });
      // Discovery can reject a new choice without retiring a pending output.
      // Reconcile the actual stream and any event that overtook this read.
      if (lane !== 'SystemAudio' || !snapshot?.output_switch) return;
      latest.SystemAudio = snapshot.output_switch.attempt_id;
      observe(snapshot.output_switch);
      if (deferred?.attempt_id === latest.SystemAudio) observe(deferred);
    };

    const switchOne = async (lane: Lane, value: string) => {
      await ready;
      if (retired) return;
      if (!session) {
        toast.error('Could not check the current recording. Reload the window to try again.');
        return;
      }
      const request = ++next;
      latest[lane] = request;
      if (lane === 'SystemAudio') deferred = null;
      if (value === 'default') {
        save(lane, null);
        return;
      }
      try {
        const reply = await invoke<boolean | OutputSwitch>('attempt_device_reconnect', {
          deviceName: deviceDisplayName(value), deviceType: lane, sessionId: session, requestId: request,
        });
        if (retired || latest[lane] !== request) return;
        if (reply === true) save(lane, value);
        else if (reply === false) throw new Error('This device is no longer available.');
        else observe(reply);
      } catch (error) {
        if (retired || latest[lane] !== request) return;
        await rejected(lane, request, error);
      }
    };
    // Mic success is a boolean, with no later effective-device event. Commit
    // B before opening C: a missing C or successful rollback leaves B active.
    // Keep just the newest waiting choice and let output proceed independently.
    let switchingMic = false;
    let queuedMic: string | undefined;
    const select = async (lane: Lane, value: string) => {
      if (lane !== 'Microphone') return switchOne(lane, value);
      if (switchingMic) {
        queuedMic = value;
        return;
      }
      switchingMic = true;
      try {
        let target: string | undefined = value;
        while (!retired && target !== undefined) {
          queuedMic = undefined;
          await switchOne(lane, target);
          target = queuedMic;
        }
      } finally {
        switchingMic = false;
      }
    };
    owner.current = { select, retire };
    return () => {
      retired = true;
      owner.current = null;
      listeners.forEach(listener => void listener.then(stop => stop(), () => {}));
    };
  }, [live, save]);

  const selectDevice = useCallback((lane: Lane, value: string) => {
    if (live) void owner.current?.select(lane, value);
    else save(lane, value === 'default' ? null : value);
  }, [live, save]);
  const retireDeviceSwitches = useCallback(() => owner.current?.retire(), []);
  return { outputSwitch: live ? output : null, selectDevice, retireDeviceSwitches };
}
