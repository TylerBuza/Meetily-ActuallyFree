/**
 * What the app (not Rust) owns about the recording in progress: the title
 * shown in the header, and notes typed during the call. Rust keeps the name
 * the recording started with, so changes made mid-call live here until the
 * meeting is saved, then land on the saved meeting.
 */
import { defaultMeetingTitle, finalizeDefaultTitle, groupMeetingTitle } from '@/lib/meeting-titles';
import type { NotesDraft } from '@/components/editor/NotesEditor';
import { noteSnapshot } from '@/lib/note-snapshot';

const TITLE_KEY = 'af-live-title';
const NOTES_KEY = 'af-live-notes';
const CHANGE_EVENT = 'af-live-session';

export interface LiveTitle {
  title: string;
  /** The user typed it, so picking a group no longer retitles the meeting. */
  manual: boolean;
  /** When the recording started (ms), for the default title's time slot. */
  startedAt: number;
}

export interface LiveNotes {
  markdown: string;
  json: unknown[] | null;
  updatedAt: number;
  /** Only set when the transcript committed but its initial notes did not. */
  failedMeetingId?: string;
}

function read<T>(storage: Storage | undefined, key: string): T | null {
  try {
    const raw = storage?.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function write(storage: Storage | undefined, key: string, value: unknown) {
  try {
    if (value === null) storage?.removeItem(key);
    else storage?.setItem(key, JSON.stringify(value));
  } catch {
    // Storage is best effort; the header still shows the title in memory.
  }
}

const session = () => (typeof window === 'undefined' ? undefined : window.sessionStorage);
// Keep the in-memory handoff usable if WebView storage is unavailable.
function local() {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; }
  catch { return undefined; }
}

export function readLiveTitle(): LiveTitle | null {
  const value = read<LiveTitle>(session(), TITLE_KEY);
  return value && typeof value.title === 'string' && value.title.trim() ? value : null;
}

export function writeLiveTitle(value: LiveTitle | null) {
  write(session(), TITLE_KEY, value);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(CHANGE_EVENT));
}

/** "Meeting · Mon, Sep 28 · 2:30 PM", or the group's "Weekly Standup — Sep 28". */
export function automaticTitle(startedAt: Date, groupName?: string | null, existingTitles: string[] = []): string {
  return groupName?.trim() ? groupMeetingTitle(groupName, startedAt, existingTitles) : defaultMeetingTitle(startedAt);
}

/**
 * The title to save when the recording ends: the user's own if they typed
 * one, otherwise the automatic title with its time slot completed.
 */
export function finalLiveTitle(fallback: string, endedAt: Date = new Date()): string {
  const live = readLiveTitle();
  if (!live) return fallback;
  if (live.manual) return live.title.trim();
  return finalizeDefaultTitle(live.title, new Date(live.startedAt), endedAt);
}

// The recorder panel can unmount before Stop, or remain mounted past commit.
// Own the debounce here so Stop can read the latest keystroke synchronously
// and endLiveSession can invalidate late conversions and unmount flushes.
type LiveDraft = { blocks: NotesDraft['json']; markdown?: string; updatedAt: number };
// undefined means this WebView has not taken ownership yet (e.g. after reload).
let latest: LiveDraft | LiveNotes | null | undefined;
let timer: number | undefined;

export function stageLiveNotes(draft: NotesDraft) {
  const revision = { blocks: draft.json, updatedAt: Date.now() };
  latest = revision;
  void draft.markdown.then(markdown => {
    if (latest === revision) latest.markdown = markdown;
  });
  window.clearTimeout(timer);
  timer = window.setTimeout(flushLiveNotes, 400);
}

export function flushLiveNotes() {
  if (timer === undefined) return;
  window.clearTimeout(timer);
  timer = undefined;
  write(local(), NOTES_KEY, readLiveNotes());
}

export function readLiveNotes(): LiveNotes | null {
  if (latest !== undefined) {
    if (!latest || 'json' in latest) return latest;
    const { markdown, json } = noteSnapshot(latest.blocks, latest.markdown);
    return { markdown: markdown ?? '', json, updatedAt: latest.updatedAt };
  }
  const value = read<LiveNotes>(local(), NOTES_KEY);
  return value && typeof value.markdown === 'string' ? value : null;
}

export function writeLiveNotes(notes: Omit<LiveNotes, 'updatedAt'> | null) {
  if (timer !== undefined) window.clearTimeout(timer);
  timer = undefined;
  latest = notes ? { ...notes, updatedAt: Date.now() } : null;
  write(local(), NOTES_KEY, latest);
}

/** A new recording starts with its automatic title and an empty page. */
export function beginLiveSession(title: string, startedAt: number) {
  writeLiveNotes(null);
  writeLiveTitle({ title, manual: false, startedAt });
}

export function endLiveSession(failed?: { meetingId: string; notes: LiveNotes }) {
  writeLiveNotes(failed ? { ...failed.notes, failedMeetingId: failed.meetingId } : null);
  writeLiveTitle(null);
}

/** A later recording owns the same slot. Only remove the failed handoff for this ID. */
export function discardFailedLiveNotes(meetingId: string) {
  if (latest && 'blocks' in latest) return;
  if (readLiveNotes()?.failedMeetingId === meetingId) writeLiveNotes(null);
}

/** Subscribe to title changes made anywhere in this window. */
export function onLiveSessionChange(handler: () => void): () => void {
  window.addEventListener(CHANGE_EVENT, handler);
  return () => window.removeEventListener(CHANGE_EVENT, handler);
}
