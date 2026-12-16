'use client';

import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import type { NotesDraft } from '@/components/editor/NotesEditor';
import type { SaveState } from '@/hooks/useAutosave';
import { blocksToMarkdown } from '@/lib/summary-markdown';
import { getMeetingNotes, saveMeetingNotes, type MeetingNotes } from '@/lib/workspace-api';

// A route can reopen before its unmount flush commits. Keep only unsettled
// edits in this WebView; a clean reopen always reads the native row again.
const unsaved = new Map<string, ReturnType<typeof createWriter>>();

function createWriter(meetingId: string) {
  let latest: NotesDraft | undefined;
  let state: SaveState = 'idle';
  let notify: ((state: SaveState) => void) | undefined;
  let timer: number | undefined;
  let writing = false;

  function update(next: SaveState) {
    state = next;
    notify?.(next);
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
      // A lossy or failed conversion is not a deletion. Preserve rich blocks
      // even when they have no text, and never reuse a previous edit's Markdown.
      const markdown = converted?.trim() ? converted : blocksToMarkdown(draft.json);
      const empty = !markdown.trim() && draft.json.every(block =>
        block.type === 'paragraph' && !block.children.length &&
        block.content.every(part => part.type === 'text' && !part.text.trim()));
      await saveMeetingNotes(meetingId, markdown.trim() ? markdown : null, empty ? null : draft.json);
      if (latest === draft) {
        latest = undefined;
        unsaved.delete(meetingId);
        update('saved');
      }
    } catch {
      if (latest === draft) {
        update('error');
        if (!notify) toast.error('Notes for the meeting you left were not saved.', {
          description: 'Retry here or reopen the meeting before closing Meetily.',
          action: { label: 'Retry save', onClick: writer.retry },
        });
      }
    } finally {
      writing = false;
      // A timer (or unmount) may already have requested the next flush.
      if (latest && latest !== draft && timer === undefined) void flush();
    }
  }

  const writer = {
    get draft() { return latest; },
    attach(listener: (state: SaveState) => void) {
      notify = listener;
      listener(state);
      return () => {
        notify = undefined;
        if (timer !== undefined) void flush();
      };
    },
    schedule(draft: NotesDraft) {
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
export function useMeetingNotes(meetingId: string) {
  const [writer] = useState(() => unsaved.get(meetingId) ?? createWriter(meetingId));
  const [state, setState] = useState<SaveState>('idle');
  const [initial, setInitial] = useState<InitialNotes>('loading');
  useEffect(() => writer.attach(setState), [writer]);
  useEffect(() => {
    if (initial !== 'loading') return;
    if (writer.draft) {
      setInitial({ json: writer.draft.json });
      return;
    }
    let cancelled = false;
    void getMeetingNotes(meetingId)
      .then(stored => !cancelled && setInitial(stored ?? {}))
      .catch(() => !cancelled && setInitial('error'));
    return () => { cancelled = true; };
  }, [initial, meetingId, writer]);

  return {
    initial, state, schedule: writer.schedule, retrySave: writer.retry,
    retryLoad: () => setInitial('loading'), loadFailed: () => setInitial('error'),
  };
}
