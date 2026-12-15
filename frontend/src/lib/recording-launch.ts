/**
 * Starts and stops a recording from anywhere in the app. The recorder page
 * owns both sequences, so from another page these open the recorder with a
 * flag it picks up on arrival; on the recorder they act right away.
 */
import { writePendingGroup, type PendingGroup } from '@/lib/groups';

export const AUTO_START_KEY = 'autoStartRecording';
export const START_RECORDING_EVENT = 'start-recording-from-sidebar';
export const STOP_REQUEST_KEY = 'af-stop-requested';
export const STOP_RECORDING_EVENT = 'af-stop-recording';

// A tray click can arrive while `/` is already in the address bar but its
// recorder hasn't mounted. Hand it off once within this shell, never on reload.
let trayStartAt: number | null = null;
const TRAY_START_TTL = 60_000;

export function cancelTrayStart() {
  trayStartAt = null;
}

export function takeTrayStart() {
  const at = trayStartAt;
  cancelTrayStart();
  return at !== null && performance.now() - at < TRAY_START_TTL;
}

export function launchRecording(navigate: (href: string) => void, options: { group?: PendingGroup | null; tray?: boolean } = {}) {
  if (options.group !== undefined) writePendingGroup(options.group);
  if (options.tray) {
    if (trayStartAt !== null && performance.now() - trayStartAt < TRAY_START_TTL) return;
    trayStartAt = performance.now();
  }
  if (window.location.pathname === '/') {
    window.dispatchEvent(new CustomEvent(START_RECORDING_EVENT));
    return;
  }
  if (options.tray) {
    try {
      navigate('/');
    } catch (error) {
      cancelTrayStart();
      throw error;
    }
    return;
  }
  try {
    sessionStorage.setItem(AUTO_START_KEY, 'true');
  } catch {
    // Without storage the recorder opens and waits for the button.
  }
  navigate('/');
}

/** Stop and save, the same way the record card's Stop button does. */
export function requestRecordingStop(navigate: (href: string) => void) {
  if (window.location.pathname === '/') {
    window.dispatchEvent(new CustomEvent(STOP_RECORDING_EVENT));
    return;
  }
  try {
    sessionStorage.setItem(STOP_REQUEST_KEY, '1');
  } catch {
    // Without storage the user can still stop from the recorder.
  }
  navigate('/');
}
