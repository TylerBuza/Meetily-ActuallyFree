/**
 * Starts and stops a recording from anywhere in the app. The recorder page
 * owns both sequences. Navigation alone must never authorize capture.
 */
import type { PendingGroup } from '@/lib/groups';
import type { AutomatedCall } from '@/lib/meeting-automation';

export const START_RECORDING_EVENT = 'start-recording-from-sidebar';
export const STOP_REQUEST_KEY = 'af-stop-requested';
export const STOP_RECORDING_EVENT = 'af-stop-recording';

type StartOptions = { group?: PendingGroup | null } | { tray: true } | { call: AutomatedCall; signal: AbortSignal };
export type RecordingLaunch = StartOptions & { token: string | null; requestedAt: number };

// One request, including its ownership, lives only in the current WebView.
// A routed Start must arrive on its own navigation, not a later visit to `/`.
let pending: RecordingLaunch | null = null;
let revision = 0;

export function cancelRecordingLaunch() {
  revision++;
  pending = null;
}

export function launchIsCurrent(request: RecordingLaunch) {
  const age = Date.now() - request.requestedAt;
  return age >= 0 && age < 60_000 && !('signal' in request && request.signal.aborted);
}

export function takeRecordingLaunch() {
  const request = pending;
  pending = null;
  if (!request || !launchIsCurrent(request) || window.location.pathname !== '/') return null;
  if (request.token && new URLSearchParams(window.location.search).get('startRecording') !== request.token) return null;
  return request;
}

// Tray and detection await native checks. Start the lifetime before that IPC:
// a later action, route change or expiry must also invalidate a delayed reply.
export function prepareRecordingLaunch(navigate: (href: string) => void, options: StartOptions) {
  const atRequest = revision;
  const origin = window.location.href;
  const requestedAt = Date.now();
  const token = window.location.pathname === '/' ? null : `${requestedAt}-${atRequest}`;
  const request = { ...options, token, requestedAt };
  return () => {
    if (atRequest !== revision || origin !== window.location.href || !launchIsCurrent(request)) return;
    if ('tray' in options && pending && 'tray' in pending && launchIsCurrent(pending)) return;
    revision++;
    pending = request;
    try {
      if (token) navigate(`/?startRecording=${token}`);
      else window.dispatchEvent(new Event(START_RECORDING_EVENT));
    } catch (error) {
      cancelRecordingLaunch();
      throw error;
    }
  };
}

export function launchRecording(navigate: (href: string) => void, options: StartOptions = {}) {
  prepareRecordingLaunch(navigate, options)();
}

// The URL can already be `/` while the recording card is still mounting.
// Keep automatic Stop in memory until the card checks ownership and takes it.
let automaticStop: { requestedAt: number; stillOwned: () => boolean } | null = null;

export function takeRecordingStop(event?: Event) {
  const request = automaticStop;
  automaticStop = null;
  if (event instanceof CustomEvent && event.detail === 'manual') return true;
  try {
    if (sessionStorage.getItem(STOP_REQUEST_KEY) === '1') {
      sessionStorage.removeItem(STOP_REQUEST_KEY);
      return true;
    }
  } catch {
    // Automatic requests only use the current WebView's memory.
  }
  if (!request) return false;
  const age = Date.now() - request.requestedAt;
  return age >= 0 && age < 60_000 && request.stillOwned();
}

/** Stop and save, the same way the record card's Stop button does. */
export function requestRecordingStop(navigate: (href: string) => void, stillOwned?: () => boolean) {
  if (stillOwned) automaticStop = { requestedAt: Date.now(), stillOwned };
  if (window.location.pathname === '/') {
    window.dispatchEvent(new CustomEvent(STOP_RECORDING_EVENT, { detail: stillOwned ? 'automatic' : 'manual' }));
    return;
  }
  if (!stillOwned) {
    try {
      sessionStorage.setItem(STOP_REQUEST_KEY, '1');
    } catch {
      // Without storage the user can still stop from the recorder.
    }
  }
  navigate('/');
}
