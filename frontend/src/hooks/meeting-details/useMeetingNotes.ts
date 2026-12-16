'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import type { NotesDraft } from '@/components/editor/NotesEditor';
import type { SaveState } from '@/hooks/useAutosave';
import { noteSnapshot } from '@/lib/note-snapshot';
import { getMeetingNotes, onWorkspaceChange, saveMeetingNotes, type MeetingNotes } from '@/lib/workspace-api';

// A route can reopen before its unmount flush commits. Keep only unsettled
// edits in this WebView; a clean reopen always reads the native row again.
const unsaved = new Map<string, ReturnType<typeof createWriter>>();
type WriterState = SaveState | 'deleted';

function createWriter(meetingId: string) {
  let latest: NotesDraft | undefined;
  let state: WriterState = 'idle';
  let notify: ((state: WriterState) => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let visible = true;
  let warning: string | number | undefined;
  let timer: number | undefined;
  let writing = false;

  // Notes stay mounted behind Ask AI. Surface an unresolved error once when
  // hidden, including a failure that occurred just before tab switch or leave.
  function warnIfHidden() {
    if (state !== 'error' || (notify && visible) || warning !== undefined) return;
    const id = toast.error('Your meeting notes were not saved.', {
      description: 'Retry here or reopen the meeting before closing Meetily.',
      duration: Infinity,
      action: { label: 'Retry save', onClick: () => { if (warning === id) writer.retry(); } },
    });
    warning = id;
  }

  function update(next: WriterState) {
    if (warning !== undefined && next !== 'error') {
      toast.dismiss(warning);
      warning = undefined;
    }
    state = next;
    notify?.(next);
    warnIfHidden();
  }

  function release() {
    unsubscribe?.();
    unsubscribe = undefined;
  }

  function retire() {
    window.clearTimeout(timer);
    timer = undefined;
    latest = undefined;
    unsaved.delete(meetingId);
    release();
    update('deleted');
  }

  async function flush() {
    window.clearTimeout(timer);
    timer = undefined;
    if (!latest || writing) return;
    const draft = latest;
    update('saving');
    const converted = await draft.markdown;
    if (latest !== draft) return;

    writing = true;
    try {
      const { markdown, json } = noteSnapshot(draft.json, converted);
      await saveMeetingNotes(meetingId, markdown, json);
      if (latest === draft) {
        latest = undefined;
        unsaved.delete(meetingId);
        if (!notify) release();
        update('saved');
      }
    } catch {
      if (latest === draft) update('error');
    } finally {
      writing = false;
      // A timer (or unmount) may already have requested the next flush.
      if (latest && latest !== draft && timer === undefined) void flush();
    }
  }

  const writer = {
    get draft() { return latest; },
    setVisible(next: boolean) {
      visible = next;
      warnIfHidden();
    },
    attach(listener: (state: WriterState) => void) {
      // Keep listening across navigation until the last write settles. A
      // successful delete can arrive while loading, debouncing or retrying.
      unsubscribe ??= onWorkspaceChange(['notes'], ({ deletedMeetingId }) => {
        if (meetingId === deletedMeetingId) retire();
      });
      notify = listener;
      listener(state);
      return () => {
        notify = undefined;
        if (!latest) release();
        warnIfHidden();
        if (timer !== undefined) void flush();
      };
    },
    schedule(draft: NotesDraft) {
      if (!notify || state === 'deleted') return;
      latest = draft;
      unsaved.set(meetingId, writer);
      update('pending');
      window.clearTimeout(timer);
      timer = window.setTimeout(flush, 800);
    },
    retry() {
      if (state === 'error') void flush();
    },
  };
  return writer;
}

type InitialNotes = Pick<MeetingNotes, 'json' | 'markdown'> | 'loading' | 'error';

/** The containing notes section is keyed by meetingId, just like its editor. */
export function useMeetingNotes(meetingId: string, visible = true) {
  const [writer] = useState(() => unsaved.get(meetingId) ?? createWriter(meetingId));
  const [state, setState] = useState<WriterState>('idle');
  const [initial, setInitial] = useState<InitialNotes>('loading');
  const deleted = state === 'deleted';
  useEffect(() => writer.attach(setState), [writer]);
  useEffect(() => writer.setVisible(visible), [writer, visible]);
  useEffect(() => {
    if (deleted || initial !== 'loading') return;
    if (writer.draft) {
      setInitial({ json: writer.draft.json });
      return;
    }
    let cancelled = false;
    void getMeetingNotes(meetingId, { forEdit: true })
      .then(stored => {
        if (cancelled) return;
        if (stored === null) setInitial({});
        else if (!stored || (!stored.updatedAt && stored.markdown == null && stored.json == null)) setInitial('error');
        else setInitial(stored);
      })
      .catch(() => !cancelled && setInitial('error'));
    return () => { cancelled = true; };
  }, [deleted, initial, meetingId, writer]);

  return {
    initial, state, schedule: writer.schedule, retrySave: writer.retry,
    retryLoad: () => setInitial('loading'), loadFailed: () => setInitial('error'),
  };
}
