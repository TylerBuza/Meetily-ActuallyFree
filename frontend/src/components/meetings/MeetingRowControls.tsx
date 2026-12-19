'use client';

import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowUpRight, Check, Download, FolderInput, MoreHorizontal, Pencil, Plus, Trash2, X } from 'lucide-react';
import type { CurrentMeeting } from '@/components/Sidebar/SidebarProvider';
import { GroupDot } from '@/components/groups/GroupBits';
import { openGroupEditor } from '@/components/groups/GroupEditor';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useWorkspace } from '@/contexts/WorkspaceContext';
import type { MeetingListActions } from '@/hooks/useMeetingList';
import { moveMeetingsToGroup } from '@/lib/meeting-actions';
import { cn } from '@/lib/utils';
import { isComposing } from '@/lib/keyboard';
import { useI18n } from '@/i18n';

type RowControls = {
  meeting: CurrentMeeting;
  title: string;
  actions: MeetingListActions;
  sidebar?: boolean;
};

export function MeetingRowTitle({
  meeting, title, actions, sidebar, renaming, active,
}: RowControls & { renaming: boolean; active?: boolean }) {
  const { t } = useI18n();
  const button = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);
  useLayoutEffect(() => {
    if (!renaming && returnFocus.current) {
      returnFocus.current = false;
      button.current?.focus({ preventScroll: true });
    }
  }, [renaming]);

  if (renaming) {
    return (
      <input
        autoFocus
        defaultValue={meeting.title}
        onFocus={(event) => event.currentTarget.select()}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (isComposing(event) || (event.key !== 'Enter' && event.key !== 'Escape')) return;
          event.preventDefault();
          event.stopPropagation();
          returnFocus.current = true;
          void actions.finishRename(meeting, event.key === 'Escape' ? null : event.currentTarget.value);
        }}
        onBlur={(event) => {
          if (!returnFocus.current) void actions.finishRename(meeting, event.currentTarget.value);
        }}
        aria-label={t('meeting.meetingTitle')}
        className={cn(
          'rounded-md border border-af-accent bg-af-panel-2 text-af-text outline-none',
          sidebar ? '-mx-1 h-6 w-[calc(100%+0.5rem)] px-1 text-[13px]' : 'h-7 w-full px-2 text-sm',
        )}
      />
    );
  }

  return (
    <button
      ref={button}
      type="button"
      aria-current={active ? 'page' : undefined}
      title={title}
      onDoubleClick={() => actions.startRename(meeting.id)}
      onKeyDown={(event) => {
        if (event.key !== 'F2' || isComposing(event)) return;
        event.preventDefault();
        actions.startRename(meeting.id);
      }}
      className={cn(
        'block w-full truncate rounded-sm text-left font-medium focus-visible:outline-offset-0',
        sidebar ? 'text-[13px] leading-5 text-af-text-2 group-hover/row:text-af-text' : 'text-sm text-af-text',
        active && 'font-semibold text-af-accent group-hover/row:text-af-accent',
      )}
    >
      {title}
    </button>
  );
}

// Only build the group choices inside an open submenu. Generating the full
// group list for every saved meeting slows initial load and filter changes.
function GroupChoices({ meeting }: { meeting: CurrentMeeting }) {
  const { groups } = useWorkspace();
  return (
    <>
      {groups.map((group) => (
        <DropdownMenuItem key={group.id} onSelect={() => void moveMeetingsToGroup([meeting.id], group.id, group.name)}>
          <GroupDot color={group.color} />
          <span className="truncate">{group.name}</span>
          {meeting.group_id === group.id && <Check className="ml-auto !text-af-accent" />}
        </DropdownMenuItem>
      ))}
      {groups.length > 0 && <DropdownMenuSeparator />}
      <DropdownMenuItem onSelect={() => openGroupEditor({ assignMeetingIds: [meeting.id] })}>
        <Plus />
        New group…
      </DropdownMenuItem>
      {meeting.group_id && (
        <DropdownMenuItem onSelect={() => void moveMeetingsToGroup([meeting.id], null)}>
          <X />
          Remove from group
        </DropdownMenuItem>
      )}
    </>
  );
}

export function MeetingRowMenu({
  meeting, title, actions, sidebar, onExport,
}: RowControls & { onExport?: (ids: string[]) => void }) {
  const { t } = useI18n();
  const [mounted, setMounted] = useState(false);
  const renaming = useRef(false);
  const focusFirst = useRef(false);
  const firstItem = useRef<HTMLDivElement>(null);

  // Both lists can contain thousands of keyboard targets. Keep the button
  // in tab order, but only attach a Radix menu (and its document listeners)
  // to a row once the user opens it. Keep it mounted for focus restoration.
  const trigger = (
    <button
      type="button"
      aria-label={t('home.actionsFor', { title })}
      aria-haspopup="menu"
      {...(!mounted && { 'aria-expanded': false })}
      onClick={(event) => {
        event.stopPropagation();
        if (mounted || event.ctrlKey) return;
        focusFirst.current = event.detail === 0;
        setMounted(true);
      }}
      onKeyDown={mounted ? undefined : (event) => {
        if (event.key !== 'ArrowDown') return;
        event.preventDefault();
        focusFirst.current = true;
        setMounted(true);
      }}
      className={cn(
        'flex shrink-0 items-center justify-center rounded-md text-af-text-3 hover:bg-af-active hover:text-af-text data-[state=open]:bg-af-active',
        sidebar
          ? 'h-6 w-6 opacity-0 transition-[opacity,background-color] focus-visible:opacity-100 group-hover/row:opacity-100 group-data-[selecting=true]/list:hidden data-[state=open]:opacity-100'
          : 'h-7 w-7',
      )}
    >
      <MoreHorizontal className={sidebar ? 'h-3.5 w-3.5' : 'h-4 w-4'} />
    </button>
  );
  if (!mounted) return trigger;

  return (
    <DropdownMenu defaultOpen>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent
        align={sidebar ? 'start' : 'end'}
        side={sidebar ? 'right' : 'bottom'}
        className="w-52"
        onClick={(event) => event.stopPropagation()}
        onFocus={(event) => {
          // The first keyboard activation precedes Radix's key listener.
          if (!focusFirst.current || event.target !== event.currentTarget) return;
          focusFirst.current = false;
          firstItem.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          // The inline input now owns focus. Returning it to the menu button
          // would immediately blur the input and commit an unchanged name.
          if (renaming.current) event.preventDefault();
          renaming.current = false;
        }}
      >
        <DropdownMenuItem ref={firstItem} onSelect={() => actions.open(meeting)}>
          <ArrowUpRight />
          Open
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => {
          renaming.current = true;
          actions.startRename(meeting.id);
        }}>
          <Pencil />
          {t('common.rename')}
        </DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <FolderInput />
            Move to group
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="max-h-72 w-56 overflow-y-auto">
            <GroupChoices meeting={meeting} />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {onExport && (
          <DropdownMenuItem onSelect={() => onExport([meeting.id])}>
            <Download />
            Export…
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="danger" onSelect={() => actions.requestDelete([meeting.id])}>
          <Trash2 />
          Delete…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
