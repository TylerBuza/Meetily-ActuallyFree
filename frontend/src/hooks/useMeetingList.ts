'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useSidebar, type CurrentMeeting } from '@/components/Sidebar/SidebarProvider';
import { renameMeeting } from '@/lib/meeting-actions';
import { isComposing } from '@/lib/keyboard';

type Modifiers = Pick<React.MouseEvent, 'shiftKey' | 'metaKey' | 'ctrlKey'>;

/** Each list has its own selection, range anchor, and inline edit. */
export function useMeetingList(orderedIds: string[]) {
  const { meetings, setCurrentMeeting } = useSidebar();
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string[] | null>(null);
  const anchor = useRef<string | null>(null);
  const selecting = selected.size > 0;

  // Filtered-out meetings are still selected. Only remove deleted meetings.
  useEffect(() => {
    const alive = new Set(meetings.map(meeting => meeting.id));
    if (anchor.current && !alive.has(anchor.current)) anchor.current = null;
    setSelected(current => {
      const next = new Set([...current].filter(id => alive.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [meetings]);

  useEffect(() => {
    if (!selecting) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !isComposing(event)) setSelected(new Set());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selecting]);

  // Memoized rows share the same handlers across filters and selections.
  // Gestures must use the order currently on screen, even after a re-sort.
  const visible = useRef({ orderedIds, selecting });
  useLayoutEffect(() => {
    visible.current = { orderedIds, selecting };
  }, [orderedIds, selecting]);

  const actions = useMemo(() => {
    const toggle = (id: string, range: boolean) => {
      const order = visible.current.orderedIds;
      const from = range && anchor.current ? order.indexOf(anchor.current) : -1;
      const to = from < 0 ? -1 : order.indexOf(id);
      anchor.current = id;
      setSelected(current => {
        const next = new Set(current);
        if (to >= 0) {
          for (let i = Math.min(from, to); i <= Math.max(from, to); i++) next.add(order[i]);
        } else if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    };

    const open = (meeting: CurrentMeeting) => {
      setCurrentMeeting({ id: meeting.id, title: meeting.title });
      router.push(`/meeting-details?id=${encodeURIComponent(meeting.id)}`);
    };

    return {
      open,
      toggle,
      activate(meeting: CurrentMeeting, event: Modifiers) {
        if (event.shiftKey || event.metaKey || event.ctrlKey || visible.current.selecting) {
          toggle(meeting.id, event.shiftKey);
        } else open(meeting);
      },
      startRename: setRenaming,
      async finishRename(meeting: CurrentMeeting, draft: string | null) {
        setRenaming(null);
        const title = draft?.trim();
        if (!title || title === meeting.title) return;
        if (await renameMeeting(meeting.id, title)) {
          // The user may already have opened another meeting during the save.
          setCurrentMeeting(current => current?.id === meeting.id ? { ...current, title } : current);
        }
      },
      requestDelete: setPendingDelete,
    };
  }, [router, setCurrentMeeting]);

  return { actions, selected, selecting, setSelected, renaming, pendingDelete, setPendingDelete };
}

export type MeetingListActions = ReturnType<typeof useMeetingList>['actions'];
