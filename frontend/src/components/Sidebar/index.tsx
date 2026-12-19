'use client';

/**
 * Primary navigation rail.
 *
 * Top to bottom: brand + collapse, the recording action (New recording, or
 * "Back to recording" with a live timer while one runs), search / command
 * bar, section links, then the meeting list grouped by date or by group, with
 * inline rename, per-row actions, and multi-select for bulk moves and deletes.
 * The rail owns its width. SidebarProvider shares the meeting list.
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import {
  CalendarDays,
  Check,
  ChevronDown,
  Contact,
  Download,
  FolderInput,
  Layers,
  Library,
  ListFilter,
  Mic,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { useSidebar, useSidebarSize, type CurrentMeeting } from './SidebarProvider';
import { RetranscriptionQueue } from './RetranscriptionQueue';
import { useMeetingList, type MeetingListActions } from '@/hooks/useMeetingList';
import { SIDEBAR_ABSOLUTE_MAX, SIDEBAR_DEFAULT, SIDEBAR_MIN } from '@/hooks/useCompactChrome';
import { useRecordingState } from '@/contexts/RecordingStateContext';
import { useImportDialog } from '@/contexts/ImportDialogContext';
import { useWorkspace } from '@/contexts/WorkspaceContext';
import { useRecordingClock } from '@/components/recording/RecordingPill';
import { cn } from '@/lib/utils';
import { dateSection, formatClock, formatDuration, formatShortDate, formatTime, parseDate } from '@/lib/dates';
import { displayTitle } from '@/lib/meeting-titles';
import { writePendingGroup } from '@/lib/groups';
import { deleteMeetings, moveMeetingsToGroup } from '@/lib/meeting-actions';
import { groupColorVar } from '@/lib/group-colors';
import { createGroupFromPicker, GroupDot, groupOptions } from '@/components/groups/GroupBits';
import { MeetingRowMenu, MeetingRowTitle } from '@/components/meetings/MeetingRowControls';
import { Hint } from '@/components/ui/tooltip';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { VisuallyHidden } from '@/components/ui/visually-hidden';
import { About } from '@/components/About';
import { Checkbox } from '@/components/ui/checkbox';
import { Kbd, Skeleton } from '@/components/ui/surface';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Combobox } from '@/components/ui/combobox';
import { ExportMeetingsDialog } from '@/components/meetings/ExportMeetingsDialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

const GROUP_BY_KEY = 'af-sidebar-group-by';

type GroupBy = 'date' | 'group';

interface Section {
  key: string;
  title: string;
  color?: string | null;
  groupId?: string;
  meetings: CurrentMeeting[];
}

function RailIcon({ children }: { children: React.ReactNode }) {
  return <span className="flex h-full w-10 max-w-full shrink-0 items-center justify-center [&_svg]:size-[18px]">{children}</span>;
}

function RailLabel({ expanded, children, className }: { expanded: boolean; children: React.ReactNode; className?: string }) {
  if (!expanded) return <span className="sr-only">{children}</span>;
  return (
    <span
      className={cn(
        'flex min-w-0 flex-1 items-center overflow-hidden whitespace-nowrap text-left',
        className,
      )}
    >
      {children}
    </span>
  );
}

function RailTip({ show, label, shortcut, children }: { show: boolean; label: string; shortcut?: string; children: React.ReactElement }) {
  return show ? (
    <Hint label={label} side="right" shortcut={shortcut}>
      {children}
    </Hint>
  ) : (
    children
  );
}

function RecordingAction({ expanded, children }: { expanded: boolean; children: React.ReactElement }) {
  const { isRecording, isPaused } = useRecordingState();
  const elapsed = useRecordingClock();
  const router = useRouter();
  const pathname = usePathname();
  if (!isRecording) return children;
  return (
    <RailTip show={!expanded} label={`Back to recording · ${formatClock(elapsed)}`}>
      <button
        type="button"
        onClick={() => router.push('/')}
        aria-label="Back to recording"
        className={cn(
          'group flex h-10 w-full items-center overflow-hidden rounded-lg text-[13px] font-semibold',
          isPaused ? 'bg-af-warning/15 text-af-warning hover:bg-af-warning/20' : 'bg-af-record/10 text-af-record hover:bg-af-record/15',
        )}
      >
        <RailIcon>
          <span className="h-2.5 w-2.5 rounded-full bg-current" />
        </RailIcon>
        <RailLabel expanded={expanded} className="justify-between pr-3">
          <span className="truncate">{isPaused ? 'Paused' : pathname === '/' ? 'Recording' : 'Back to recording'}</span>
          <span className="ml-2 font-medium tabular-nums">{formatClock(elapsed)}</span>
        </RailLabel>
      </button>
    </RailTip>
  );
}

const navClass = (active: boolean) =>
  cn(
    'flex h-9 w-full items-center overflow-hidden rounded-md text-[13px] font-medium',
    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent',
    active ? 'bg-af-accent/15 font-semibold text-af-accent' : 'text-af-text-2 hover:bg-af-hover hover:text-af-text',
  );

function useStoredGroupBy(): [GroupBy, (next: GroupBy) => void] {
  const [value, setValue] = useState<GroupBy>('date');
  useEffect(() => {
    try {
      if (localStorage.getItem(GROUP_BY_KEY) === 'group') setValue('group');
    } catch {
      // Storage unavailable: keep the default.
    }
  }, []);
  const set = (next: GroupBy) => {
    setValue(next);
    try {
      localStorage.setItem(GROUP_BY_KEY, next);
    } catch {
      // Not remembered, still applied.
    }
  };
  return [value, set];
}

const Sidebar: React.FC = () => {
  const router = useRouter();
  const pathname = usePathname();
  const { currentMeeting, meetings, meetingsStatus, refetchMeetings, handleRecordingToggle } = useSidebar();
  const { isCollapsed, sidebarWidth, setSidebarWidth, toggleRail, previewSidebar } = useSidebarSize();
  const { openImportDialog } = useImportDialog();
  const { groups, groupById } = useWorkspace();
  const expanded = !isCollapsed;

  const [groupBy, setGroupBy] = useStoredGroupBy();
  const [bulkMoveOpen, setBulkMoveOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const activeMeetingId = pathname === '/meeting-details' ? currentMeeting?.id : undefined;

  const sections = useMemo<Section[]>(() => {
    const sorted = [...meetings].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? ''));
    if (groupBy === 'group') {
      const byGroup = new Map<string, Section>();
      const loose: CurrentMeeting[] = [];
      for (const meeting of sorted) {
        const group = groupById(meeting.group_id);
        if (!group) {
          loose.push(meeting);
          continue;
        }
        const section = byGroup.get(group.id) ?? { key: group.id, title: group.name, color: group.color, groupId: group.id, meetings: [] };
        section.meetings.push(meeting);
        byGroup.set(group.id, section);
      }
      const ordered = [...byGroup.values()];
      if (loose.length) ordered.push({ key: 'no-group', title: 'No group', meetings: loose });
      return ordered;
    }
    const byDate = new Map<string, Section>();
    const now = new Date();
    for (const meeting of sorted) {
      const date = parseDate(meeting.created_at);
      const title = date ? dateSection(date, now) : 'Older';
      const section = byDate.get(title) ?? { key: title, title, meetings: [] };
      section.meetings.push(meeting);
      byDate.set(title, section);
    }
    return [...byDate.values()];
  }, [meetings, groupBy, groupById]);

  const orderedIds = useMemo(() => sections.flatMap((section) => section.meetings.map((meeting) => meeting.id)), [sections]);
  const {
    actions, selected: selectedIds, setSelected: setSelectedIds, selecting,
    renaming: renamingId, pendingDelete, setPendingDelete,
  } = useMeetingList(orderedIds);

  useEffect(() => {
    if (listRef.current) listRef.current.inert = !expanded;
  }, [expanded]);

  const confirmDelete = async () => {
    if (!pendingDelete) return;
    const deleted = await deleteMeetings(pendingDelete);
    if (deleted.length > 0) {
      setSelectedIds(new Set());
      if (activeMeetingId && deleted.includes(activeMeetingId)) router.push('/');
    }
  };

  const recordForGroup = (group: { id: string; name: string }) => {
    writePendingGroup(group);
    handleRecordingToggle();
  };

  // Resizable rail.
  const [dragging, setDragging] = useState(false);
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);
  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || endDrag.current) return;
    event.preventDefault();
    const originX = event.clientX;
    const originWidth = sidebarWidth;
    setDragging(true);
    document.documentElement.setAttribute('data-sidebar-drag', '');
    // Fast mice can deliver several moves between paints. Only the latest
    // width is useful, and the release must win over a pending preview.
    let frame: number | undefined;
    let next = originWidth;
    const move = (moveEvent: PointerEvent) => {
      next = originWidth + moveEvent.clientX - originX;
      if (frame == null) frame = requestAnimationFrame(() => {
        frame = undefined;
        previewSidebar(next);
      });
    };
    const cleanup = () => {
      if (frame != null) cancelAnimationFrame(frame);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', cancel);
      window.removeEventListener('blur', cancel);
      document.documentElement.removeAttribute('data-sidebar-drag');
      endDrag.current = null;
    };
    const stop = (endEvent: PointerEvent) => {
      cleanup();
      setDragging(false);
      setSidebarWidth(originWidth + endEvent.clientX - originX, originWidth);
    };
    const cancel = () => {
      cleanup();
      setDragging(false);
      setSidebarWidth(originWidth);
    };
    endDrag.current = cleanup;
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', cancel);
    window.addEventListener('blur', cancel);
  };

  const openSearch = () => window.dispatchEvent(new CustomEvent('open-global-search'));
  const isContacts = pathname === '/contacts' || pathname === '/person';
  const isGroups = pathname === '/groups';
  const isLibrary = pathname === '/meetings';
  const isSettings = pathname === '/settings';

  return (
    <div
      className={cn(
        'af-rail fixed left-0 top-0 z-20 h-screen overflow-hidden',
        dragging && 'is-resizing',
      )}
      style={{ width: sidebarWidth }}
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize sidebar"
        aria-valuemin={SIDEBAR_MIN}
        aria-valuemax={SIDEBAR_ABSOLUTE_MAX}
        aria-valuenow={sidebarWidth}
        tabIndex={0}
        onKeyDown={(event) => {
          const wider = event.key === 'ArrowRight';
          const narrower = event.key === 'ArrowLeft';
          if (!wider && !narrower && event.key !== 'Home' && event.key !== 'End') return;
          event.preventDefault();
          if (event.key === 'Home') setSidebarWidth(SIDEBAR_MIN);
          else if (event.key === 'End') setSidebarWidth(SIDEBAR_ABSOLUTE_MAX);
          else if (wider && !expanded) toggleRail();
          else if (narrower && sidebarWidth <= SIDEBAR_DEFAULT) setSidebarWidth(SIDEBAR_MIN);
          else setSidebarWidth(sidebarWidth + (wider ? 16 : -16));
        }}
        onPointerDown={startResize}
        className="af-rail-resize absolute inset-y-0 right-0 z-10 w-1.5 cursor-col-resize touch-none focus-visible:bg-af-accent focus-visible:outline-none"
      />

      <div className="flex h-full w-full min-w-0 flex-col overflow-hidden">
        {/* Wordmark (opens About) and the collapse button. The button is pinned
            to the rail's right edge, so it glides with the rail as it opens and
            closes and lands in the icon column when collapsed; its two icons
            cross-fade. The row keeps its height, so nothing below it moves, and
            its empty space drags the window (the app draws its own title bar on
            Windows). */}
        <div data-tauri-drag-region="deep" className="relative flex h-14 shrink-0 items-center px-3">
          <Dialog>
            <DialogTrigger asChild>
              <button
                type="button"
                aria-label="About Meetily"
                tabIndex={expanded ? undefined : -1}
                aria-hidden={expanded ? undefined : true}
                className={cn(
                  'mr-10 flex h-10 min-w-0 flex-1 items-center overflow-hidden rounded-md px-1 text-left hover:bg-af-hover',
                  !expanded && 'hidden',
                )}
              >
                <span className="whitespace-nowrap text-[17px] font-bold tracking-tight text-[var(--af-c-blue)]">
                  Meetily <span className="text-sm font-semibold text-[color-mix(in_srgb,var(--af-c-blue)_65%,var(--af-text-2))]">· Actually Free</span>
                </span>
              </button>
            </DialogTrigger>
            <DialogContent aria-describedby={undefined}>
              <VisuallyHidden>
                <DialogTitle>About Meetily</DialogTitle>
              </VisuallyHidden>
              <About />
            </DialogContent>
          </Dialog>
          <Hint label={expanded ? 'Collapse sidebar' : 'Expand sidebar'} side="right">
            <button
              type="button"
              onClick={toggleRail}
              aria-label={expanded ? 'Collapse sidebar' : 'Expand sidebar'}
              aria-expanded={expanded}
              className={cn(
                'absolute right-3 top-1/2 flex h-9 w-10 -translate-y-1/2 items-center justify-center rounded-lg text-af-text-3 transition-colors hover:bg-af-hover hover:text-af-text',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent/60',
              )}
            >
              <span className="relative h-[18px] w-[18px]">
                <PanelLeftClose
                  className={cn('absolute inset-0 h-[18px] w-[18px] transition-opacity duration-100', expanded ? 'opacity-100' : 'opacity-0')}
                />
                <PanelLeftOpen
                  className={cn('absolute inset-0 h-[18px] w-[18px] transition-opacity duration-100', expanded ? 'opacity-0' : 'opacity-100')}
                />
              </span>
            </button>
          </Hint>
        </div>

        <div className="flex shrink-0 flex-col gap-2 px-3">
          <RecordingAction expanded={expanded}>
            <div className="flex h-10 w-full items-stretch overflow-hidden rounded-lg bg-af-record-fill text-white shadow-sm">
              <RailTip show={!expanded} label="New recording">
                <button
                  type="button"
                  onClick={handleRecordingToggle}
                  aria-label="New recording"
                  className="flex min-w-0 flex-1 items-center text-sm font-semibold transition-colors hover:bg-black/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/60"
                >
                  <RailIcon>
                    <Mic />
                  </RailIcon>
                  <RailLabel expanded={expanded}>
                    <span className="truncate">New recording</span>
                  </RailLabel>
                </button>
              </RailTip>
              {expanded && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      aria-label="More ways to start"
                      className="flex w-9 shrink-0 items-center justify-center border-l border-white/20 transition-colors hover:bg-black/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-white/60 data-[state=open]:bg-black/15"
                    >
                      <ChevronDown className="h-4 w-4" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-60">
                    <DropdownMenuItem onSelect={() => openImportDialog()}>
                      <Upload />
                      Import an audio file…
                    </DropdownMenuItem>
                    {groups.length > 0 && (
                      <DropdownMenuSub>
                        <DropdownMenuSubTrigger>
                          <Layers />
                          Record for a group
                        </DropdownMenuSubTrigger>
                        <DropdownMenuSubContent className="max-h-72 w-56 overflow-y-auto">
                          {groups.map((group) => (
                            <DropdownMenuItem key={group.id} onSelect={() => recordForGroup(group)}>
                              <GroupDot color={group.color} />
                              <span className="truncate">{group.name}</span>
                            </DropdownMenuItem>
                          ))}
                        </DropdownMenuSubContent>
                      </DropdownMenuSub>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
            </div>
          </RecordingAction>

          <RetranscriptionQueue expanded={expanded} />

          {/* Search / command bar */}
          <RailTip show={!expanded} label="Search or run a command" shortcut="Ctrl K">
            <button
              type="button"
              onClick={openSearch}
              aria-label="Search or run a command"
              className="flex h-9 w-full items-center overflow-hidden rounded-md border border-af-border-strong bg-af-panel text-af-text-3 hover:border-af-text-4 hover:text-af-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent"
            >
              <RailIcon>
                <Search />
              </RailIcon>
              <RailLabel expanded={expanded} className="justify-between pr-2">
                <span className="truncate text-[13px]">Search or jump to…</span>
                <Kbd>Ctrl K</Kbd>
              </RailLabel>
            </button>
          </RailTip>

          <nav className="mt-1 flex flex-col gap-0.5" aria-label="Sections">
            <RailTip show={!expanded} label="Contacts">
              <button type="button" onClick={() => router.push('/contacts')} className={navClass(isContacts)} aria-current={isContacts ? 'page' : undefined}>
                <RailIcon>
                  <Contact />
                </RailIcon>
                <RailLabel expanded={expanded}>Contacts</RailLabel>
              </button>
            </RailTip>
            <RailTip show={!expanded} label="Groups">
              <button type="button" onClick={() => router.push('/groups')} className={navClass(isGroups)} aria-current={isGroups ? 'page' : undefined}>
                <RailIcon>
                  <Layers />
                </RailIcon>
                <RailLabel expanded={expanded}>Groups</RailLabel>
              </button>
            </RailTip>
            <RailTip show={!expanded} label="All meetings">
              <button type="button" onClick={() => router.push('/meetings')} className={navClass(isLibrary)} aria-current={isLibrary ? 'page' : undefined}>
                <RailIcon>
                  <Library />
                </RailIcon>
                <RailLabel expanded={expanded}>All meetings</RailLabel>
              </button>
            </RailTip>
          </nav>
        </div>

        {/* Meeting list */}
        <div
          ref={listRef}
          aria-hidden={!expanded}
          className={cn(
            'mt-3 flex min-h-0 flex-1 flex-col',
            !expanded && 'hidden',
          )}
        >
          <div className="mx-3 flex shrink-0 items-center justify-between border-t border-af-border px-1 pb-1 pt-2">
            <span className="text-[11px] font-semibold uppercase tracking-[0.1em] text-af-text-3">Meetings</span>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Meeting list options"
                  className="flex h-6 w-6 items-center justify-center rounded-md text-af-text-3 transition-colors hover:bg-af-hover hover:text-af-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent/60 data-[state=open]:bg-af-hover"
                >
                  <ListFilter className="h-3.5 w-3.5" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-52">
                <DropdownMenuLabel>Arrange by</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={groupBy} onValueChange={(value) => setGroupBy(value as GroupBy)}>
                  <DropdownMenuRadioItem value="date">Date</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="group">Group</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={() => orderedIds[0] && setSelectedIds(new Set([orderedIds[0]]))} disabled={orderedIds.length === 0}>
                  <Check />
                  Select meetings
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => router.push('/meetings')}>
                  <Library />
                  Open the library
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          <div data-selecting={selecting} className="group/list custom-scrollbar min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {meetingsStatus === 'loading' ? (
              <div className="mx-2 mt-2 space-y-2" aria-busy="true" aria-label="Loading meetings">
                <Skeleton className="h-10" />
                <Skeleton className="h-10" />
              </div>
            ) : meetingsStatus === 'error' ? (
              <div role="alert" className="mx-2 mt-3 text-xs text-af-text-3">
                Couldn’t load meetings.{' '}
                <button type="button" className="text-af-accent hover:underline" onClick={refetchMeetings}>Retry</button>
              </div>
            ) : sections.length === 0 ? (
              <div className="mx-2 mt-2 rounded-xl border border-dashed border-af-border-strong px-3 py-5 text-center">
                <CalendarDays className="mx-auto h-5 w-5 text-af-text-4" />
                <p className="mt-2 text-xs font-medium text-af-text-2">No meetings yet</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-af-text-4">Your recordings will show up here.</p>
              </div>
            ) : (
              sections.map((section) => (
                <div key={section.key} className="mt-2 first:mt-0">
                  <div className="flex items-center gap-1.5 px-2 pb-0.5 pt-1.5">
                    {section.groupId ? (
                      <button
                        type="button"
                        onClick={() => router.push(`/groups?id=${encodeURIComponent(section.groupId!)}`)}
                        className="min-w-0 truncate rounded text-xs font-medium text-af-text-3 hover:text-af-text"
                      >
                        {section.title}
                      </button>
                    ) : (
                      <span className="truncate text-xs font-medium text-af-text-3">{section.title}</span>
                    )}
                    <span className="rounded bg-af-text/[0.07] px-1 text-[10px] tabular-nums text-af-text-3">{section.meetings.length}</span>
                  </div>
                  {section.meetings.map((meeting) => (
                    <MeetingRow
                      key={meeting.id}
                      meeting={meeting}
                      groupColor={groupById(meeting.group_id)?.color}
                      groupName={groupBy === 'date' ? groupById(meeting.group_id)?.name ?? null : null}
                      showTimeOnly={groupBy === 'date' && (section.title === 'Today' || section.title === 'Yesterday')}
                      active={meeting.id === activeMeetingId}
                      selected={selectedIds.has(meeting.id)}
                      renaming={renamingId === meeting.id}
                      actions={actions}
                    />
                  ))}
                </div>
              ))
            )}
          </div>

          {selecting && (
            <div className="mx-2 mb-2 shrink-0 animate-af-rise rounded-xl border border-af-border-strong bg-af-elevated p-1.5 shadow-lg">
              <div className="flex items-center justify-between px-1.5 pb-1">
                <span className="text-xs font-medium text-af-text">{selectedIds.size} selected</span>
                <div className="flex items-center gap-0.5">
                  <button
                    type="button"
                    onClick={() => setSelectedIds(new Set(orderedIds))}
                    className="rounded px-1.5 py-0.5 text-[11px] text-af-text-3 transition-colors hover:bg-af-hover hover:text-af-text"
                  >
                    All
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedIds(new Set())}
                    aria-label="Clear selection"
                    className="flex h-6 w-6 items-center justify-center rounded-md text-af-text-3 transition-colors hover:bg-af-hover hover:text-af-text"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
              <div className="flex gap-1">
                <Combobox
                  value={null}
                  open={bulkMoveOpen}
                  onOpenChange={setBulkMoveOpen}
                  onChange={async (groupId, option) => {
                    const ok = await moveMeetingsToGroup([...selectedIds], groupId, option?.label);
                    if (ok) setSelectedIds(new Set());
                  }}
                  options={groupOptions(groups)}
                  clearLabel="Remove from group"
                  searchPlaceholder="Move to group…"
                  onCreate={createGroupFromPicker}
                  createLabel={(query) => `Create group “${query}”`}
                  side="top"
                  trigger={
                    <button
                      type="button"
                      className="flex h-8 flex-1 items-center justify-center gap-1.5 rounded-lg bg-af-panel-2 text-xs font-medium text-af-text transition-colors hover:bg-af-hover"
                    >
                      <FolderInput className="h-3.5 w-3.5" />
                      Move to group
                    </button>
                  }
                />
                <Hint label="Export">
                  <button
                    type="button"
                    onClick={() => setExportOpen(true)}
                    aria-label="Export selected meetings"
                    className="flex h-8 w-9 items-center justify-center rounded-lg bg-af-panel-2 text-af-text-2 transition-colors hover:bg-af-hover hover:text-af-text"
                  >
                    <Download className="h-3.5 w-3.5" />
                  </button>
                </Hint>
                <button
                  type="button"
                  onClick={() => setPendingDelete([...selectedIds])}
                  aria-label="Delete selected meetings"
                  className="flex h-8 w-9 items-center justify-center rounded-lg bg-af-danger/[0.12] text-af-danger transition-colors hover:bg-af-danger/20"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        {/* h-14 matches the meeting page's playback bar, so their top borders line up. */}
        <div className={cn('mx-3 mt-auto flex h-14 shrink-0 flex-col justify-center border-t transition-colors', expanded ? 'border-af-border' : 'border-transparent')}>
          <RailTip show={!expanded} label="Settings">
            <button type="button" onClick={() => router.push('/settings')} className={navClass(isSettings)} aria-current={isSettings ? 'page' : undefined}>
              <RailIcon>
                <Settings />
              </RailIcon>
              <RailLabel expanded={expanded}>Settings</RailLabel>
            </button>
          </RailTip>
        </div>
      </div>

      <ExportMeetingsDialog
        open={exportOpen}
        onOpenChange={setExportOpen}
        meetings={!exportOpen ? [] : meetings
          .filter((meeting) => selectedIds.has(meeting.id))
          .map((meeting) => ({ ...meeting, groupName: groupById(meeting.group_id)?.name ?? null }))}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => !open && setPendingDelete(null)}
        variant="danger"
        title={pendingDelete && pendingDelete.length > 1 ? `Delete ${pendingDelete.length} meetings?` : 'Delete this meeting?'}
        description="The transcript, summary, notes, and action items are removed. Audio files stay in your recordings folder."
        confirmLabel="Delete"
        onConfirm={confirmDelete}
      />
    </div>
  );
};

interface MeetingRowProps {
  groupColor?: string | null;
  meeting: CurrentMeeting;
  /** Shown in the details line when meetings are listed by date. */
  groupName?: string | null;
  showTimeOnly: boolean;
  active: boolean;
  selected: boolean;
  renaming: boolean;
  actions: MeetingListActions;
}

const MeetingRow = React.memo(function MeetingRow({
  meeting,
  groupColor,
  groupName,
  showTimeOnly,
  active,
  selected,
  renaming,
  actions,
}: MeetingRowProps) {
  const date = parseDate(meeting.created_at);
  const title = displayTitle(meeting.title, meeting.created_at);
  // Automatic titles already include the group. Leave room for the time and
  // duration even when a manually named meeting belongs to a very long group.
  const group = groupName && title !== groupName && !title.startsWith(`${groupName} — `) ? groupName : null;
  const meta = [date ? (showTimeOnly ? formatTime(date) : formatShortDate(date)) : null, formatDuration(meeting.duration_seconds), group]
    .filter(Boolean)
    .join(' · ');

  return (
    <div
      onClick={renaming ? undefined : (event) => actions.activate(meeting, event)}
      className={cn(
        'group/row relative flex h-12 cursor-pointer select-none items-center gap-1 rounded-md px-1.5 transition-colors duration-100 [content-visibility:auto]',
        selected ? 'bg-af-accent/[0.12]' : active ? 'bg-af-accent/15' : 'hover:bg-af-hover focus-within:bg-af-hover',
      )}
    >
      <span className="relative flex h-4 w-4 shrink-0 items-center justify-center" onClick={(event) => event.stopPropagation()}>
        {!selected && (
          <span
            aria-hidden
            className="pointer-events-none absolute h-1.5 w-1.5 rounded-full bg-af-text-4/50 group-hover/row:invisible group-focus-within/row:invisible group-data-[selecting=true]/list:invisible"
            style={groupColor ? { backgroundColor: groupColorVar(groupColor) } : undefined}
          />
        )}
        <Checkbox
          checked={selected}
          onClick={(event) => {
            event.stopPropagation();
            actions.toggle(meeting.id, event.shiftKey);
          }}
          aria-label={selected ? `Deselect ${title}` : `Select ${title}`}
          className="opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 group-data-[selecting=true]/list:opacity-100"
        />
      </span>

      <div className="min-w-0 flex-1">
        <MeetingRowTitle sidebar meeting={meeting} title={title} actions={actions} active={active} renaming={renaming} />
        {meta && <p className="truncate text-[11px] leading-4 text-af-text-3" title={meta}>{meta}</p>}
      </div>

      {!renaming && <MeetingRowMenu sidebar meeting={meeting} title={title} actions={actions} />}
    </div>
  );
});

export default Sidebar;
