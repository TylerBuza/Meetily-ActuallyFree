'use client';

/**
 * Every meeting in one list: search, filter by group, contact and date, sort,
 * and act on many at once (move to a group, export, delete). Built for people
 * with a long history who want to sort it into groups.
 *
 * `/meetings?person=<id>` opens it filtered to one contact.
 */
import { memo, useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { invoke } from '@tauri-apps/api/core';
import {
  Download,
  FileAudio,
  FolderInput,
  Library,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useSidebar, type CurrentMeeting } from '@/components/Sidebar/SidebarProvider';
import { useMeetingList, type MeetingListActions } from '@/hooks/useMeetingList';
import { useWorkspace } from '@/contexts/WorkspaceContext';
import { useImportDialog } from '@/contexts/ImportDialogContext';
import { Avatar } from '@/components/ui/avatar';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Combobox } from '@/components/ui/combobox';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState, PageHeader } from '@/components/ui/surface';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { createGroupFromPicker, GroupChip, GroupDot, groupOptions } from '@/components/groups/GroupBits';
import { ExportMeetingsDialog } from '@/components/meetings/ExportMeetingsDialog';
import { MeetingRowMenu, MeetingRowTitle } from '@/components/meetings/MeetingRowControls';
import { dateSection, formatDuration, formatMonthDay, formatTime, parseDate } from '@/lib/dates';
import { displayTitle } from '@/lib/meeting-titles';
import { deleteMeetings, moveMeetingsToGroup } from '@/lib/meeting-actions';
import { onWorkspaceChange, type GroupSummary } from '@/lib/workspace-api';
import type { PersonProfile } from '@/types';

type Sort = 'newest' | 'oldest' | 'longest';
type Range = 'any' | 'week' | 'month' | 'year';

const RANGE_DAYS: Record<Range, number | null> = { any: null, week: 7, month: 31, year: 366 };
const ALL_GROUPS = '__all__';
const NO_GROUP = '__none__';

function totalDuration(meetings: CurrentMeeting[]): string {
  const seconds = meetings.reduce((sum, meeting) => sum + (meeting.duration_seconds ?? 0), 0);
  const hours = Math.floor(seconds / 3600);
  if (hours >= 1) return `${hours} hour${hours === 1 ? '' : 's'} recorded`;
  const minutes = Math.round(seconds / 60);
  return minutes > 0 ? `${minutes} min recorded` : '';
}

export default function MeetingsPage() {
  const router = useRouter();
  const { meetings, meetingsStatus, refetchMeetings } = useSidebar();
  const { groups, groupById, people } = useWorkspace();
  const { openImportDialog } = useImportDialog();

  const [query, setQuery] = useState('');
  const [groupFilter, setGroupFilter] = useState<string>(ALL_GROUPS);
  const [personFilter, setPersonFilter] = useState<string | null>(null);
  // Meetings where the chosen contact is a named speaker; null while loading.
  const [personMeetings, setPersonMeetings] = useState<Set<string> | null>(null);
  const [range, setRange] = useState<Range>('any');
  const [sort, setSort] = useState<Sort>('newest');
  const [exportIds, setExportIds] = useState<string[] | null>(null);
  const [moveOpen, setMoveOpen] = useState(false);

  useEffect(() => {
    const requested = new URLSearchParams(window.location.search).get('person');
    if (requested) setPersonFilter(requested);
  }, []);

  const choosePerson = (personId: string | null) => {
    setPersonFilter(personId);
    // Keep the link shareable within the app, e.g. back from a meeting.
    const search = personId ? `?person=${encodeURIComponent(personId)}` : '';
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${search}`);
  };

  useEffect(() => {
    if (!personFilter) {
      setPersonMeetings(null);
      return;
    }
    let cancelled = false;
    const load = () => {
      invoke<PersonProfile>('api_get_person_profile', { personId: personFilter })
        .then((profile) => !cancelled && setPersonMeetings(new Set(profile.meetings.map((meeting) => meeting.meetingId))))
        .catch(() => !cancelled && setPersonMeetings(new Set()));
    };
    setPersonMeetings(null);
    load();
    // Renames and merges change who spoke in which meeting.
    const stop = onWorkspaceChange(['people', 'meetings'], load);
    return () => {
      cancelled = true;
      stop();
    };
  }, [personFilter]);

  const personOptions = useMemo(
    () =>
      people
        .filter((person) => person.meetingCount > 0 || person.id === personFilter)
        .map((person) => ({
          value: person.id,
          label: person.displayName,
          description: [person.role, person.company, `${person.meetingCount} meeting${person.meetingCount === 1 ? '' : 's'}`]
            .filter(Boolean)
            .join(' · '),
          keywords: [person.company ?? '', person.role ?? '', person.email ?? ''].filter(Boolean),
          icon: <Avatar name={person.displayName} size="xs" />,
        })),
    [people, personFilter],
  );

  const personLoading = personFilter !== null && personMeetings === null;

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const days = RANGE_DAYS[range];
    const cutoff = days ? Date.now() - days * 86_400_000 : null;
    const list = meetings.filter((meeting) => {
      if (personFilter && personMeetings && !personMeetings.has(meeting.id)) return false;
      if (groupFilter === NO_GROUP && meeting.group_id) return false;
      if (groupFilter !== ALL_GROUPS && groupFilter !== NO_GROUP && meeting.group_id !== groupFilter) return false;
      if (cutoff !== null) {
        const date = parseDate(meeting.created_at);
        if (!date || date.getTime() < cutoff) return false;
      }
      if (needle) {
        const title = displayTitle(meeting.title, meeting.created_at).toLowerCase();
        const group = groupById(meeting.group_id)?.name.toLowerCase() ?? '';
        if (!title.includes(needle) && !group.includes(needle)) return false;
      }
      return true;
    });
    return list.sort((a, b) => {
      if (sort === 'longest') return (b.duration_seconds ?? 0) - (a.duration_seconds ?? 0);
      const order = (a.created_at ?? '').localeCompare(b.created_at ?? '');
      return sort === 'oldest' ? order : -order;
    });
  }, [meetings, query, groupFilter, personFilter, personMeetings, range, sort, groupById]);

  const sections = useMemo(() => {
    if (sort === 'longest') return [{ title: 'Longest first', meetings: filtered }];
    const now = new Date();
    const map = new Map<string, CurrentMeeting[]>();
    for (const meeting of filtered) {
      const date = parseDate(meeting.created_at);
      const title = date ? dateSection(date, now) : 'Undated';
      const entries = map.get(title);
      if (entries) entries.push(meeting);
      else map.set(title, [meeting]);
    }
    return [...map.entries()].map(([title, items]) => ({ title, meetings: items }));
  }, [filtered, sort]);

  const orderedIds = useMemo(() => filtered.map((meeting) => meeting.id), [filtered]);
  const { actions, selected, setSelected, selecting, renaming, pendingDelete, setPendingDelete } = useMeetingList(orderedIds);
  const filtersActive = query.trim() !== '' || groupFilter !== ALL_GROUPS || personFilter !== null || range !== 'any';

  const clearFilters = () => {
    setQuery('');
    setGroupFilter(ALL_GROUPS);
    choosePerson(null);
    setRange('any');
  };

  const exportList = useMemo(() => {
    if (!exportIds) return [];
    const selectedIds = new Set(exportIds);
    return meetings
      .filter((meeting) => selectedIds.has(meeting.id))
      .map((meeting) => ({ ...meeting, groupName: groupById(meeting.group_id)?.name ?? null }));
  }, [meetings, exportIds, groupById]);

  const summaryLine = [
    `${meetings.length} meeting${meetings.length === 1 ? '' : 's'}`,
    totalDuration(meetings),
    groups.length > 0 ? `${groups.length} group${groups.length === 1 ? '' : 's'}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="h-full overflow-y-auto scroll-pb-24 bg-af-panel">
      <div className="mx-auto w-full max-w-5xl px-5 pb-32 pt-5 pane-md:px-8 pane-md:pt-7">
        <PageHeader
          title="All meetings"
          description={meetingsStatus === 'ready' ? summaryLine : '\u00a0'}
          actions={
            <Button variant="secondary" size="sm" onClick={() => openImportDialog()}>
              <FileAudio />
              Import a recording
            </Button>
          }
        />

        <div className="mt-5 grid grid-cols-2 items-center gap-2 pane-md:grid-cols-4 pane-lg:grid-cols-[minmax(0,1.6fr)_repeat(2,minmax(0,1fr))_repeat(2,8.5rem)]">
          <div className="relative col-span-full min-w-0 pane-lg:col-auto">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-af-text-4" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Filter by title or group"
              className="pl-9"
              aria-label="Filter meetings"
            />
          </div>
          <Select value={groupFilter} onValueChange={setGroupFilter}>
            <SelectTrigger aria-label="Group">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_GROUPS}>All groups</SelectItem>
              <SelectItem value={NO_GROUP}>Not in a group</SelectItem>
              {groups.map((group) => (
                <SelectItem key={group.id} value={group.id}>
                  <span className="flex items-center gap-2">
                    <GroupDot color={group.color} />
                    {group.name}
                  </span>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Combobox
            value={personFilter}
            onChange={(value) => choosePerson(value)}
            options={personOptions}
            placeholder="Anyone"
            clearLabel="Anyone"
            searchPlaceholder="Find a contact"
            emptyText="No contacts with meetings yet"
            triggerClassName="w-full text-af-text"
            aria-label="Contact"
          />
          <Select value={range} onValueChange={(value) => setRange(value as Range)}>
            <SelectTrigger aria-label="Date range">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="any">Any time</SelectItem>
              <SelectItem value="week">Past week</SelectItem>
              <SelectItem value="month">Past month</SelectItem>
              <SelectItem value="year">Past year</SelectItem>
            </SelectContent>
          </Select>
          <Select value={sort} onValueChange={(value) => setSort(value as Sort)}>
            <SelectTrigger aria-label="Sort">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="newest">Newest first</SelectItem>
              <SelectItem value="oldest">Oldest first</SelectItem>
              <SelectItem value="longest">Longest first</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="mt-5">
          {meetingsStatus === 'error' ? (
            <EmptyState
              icon={<Library />}
              title="Couldn’t load meetings"
              action={<Button variant="secondary" onClick={refetchMeetings}>Retry</Button>}
            />
          ) : meetingsStatus === 'loading' || personLoading ? (
            <div className="space-y-2" aria-busy="true" aria-label="Loading meetings">
              <div className="af-skeleton h-12 rounded-xl" />
              <div className="af-skeleton h-12 rounded-xl" />
              <div className="af-skeleton h-12 rounded-xl" />
            </div>
          ) : meetings.length === 0 ? (
            <EmptyState
              icon={<Library />}
              title="No meetings yet"
              description="Recordings and imported audio show up here, ready to sort into groups."
              action={
                <div className="flex gap-2">
                  <Button onClick={() => router.push('/')}>Start recording</Button>
                  <Button variant="secondary" onClick={() => openImportDialog()}>
                    Import a recording
                  </Button>
                </div>
              }
            />
          ) : filtered.length === 0 ? (
            <EmptyState
              icon={<Search />}
              title="No meetings match"
              description="Try a different word, group, contact or time range."
              action={
                <Button variant="secondary" onClick={clearFilters}>
                  Clear filters
                </Button>
              }
            />
          ) : (
            <>
              <div className="flex items-center gap-3 px-3 pb-1 text-xs font-medium text-af-text-3">
                <Checkbox
                  checked={selected.size > 0 && orderedIds.every((id) => selected.has(id)) ? true : selected.size > 0 ? 'indeterminate' : false}
                  onCheckedChange={(checked) => setSelected(checked === true ? new Set(orderedIds) : new Set())}
                  aria-label="Select all shown"
                />
                <span className="flex-1">
                  {filtersActive ? `${filtered.length} of ${meetings.length} shown` : `${filtered.length} meetings`}
                </span>
                {filtersActive && (
                  <button type="button" onClick={clearFilters} className="rounded px-1.5 py-0.5 transition-colors hover:bg-af-hover hover:text-af-text-2">
                    Clear filters
                  </button>
                )}
              </div>
              {sections.map((section) => (
                <section key={section.title} className="mt-3 first:mt-1">
                  <h2 className="px-3 pb-1.5 text-xs font-semibold text-af-text-2">
                    {section.title}
                    <span className="ml-2 font-normal tabular-nums text-af-text-4">{section.meetings.length}</span>
                  </h2>
                  <ul className="overflow-hidden rounded-xl border border-af-border bg-af-panel-2/50">
                    {section.meetings.map((meeting) => (
                      <LibraryRow
                        key={meeting.id}
                        meeting={meeting}
                        group={groupById(meeting.group_id)}
                        timeZoneOffset={parseDate(meeting.created_at)?.getTimezoneOffset()}
                        selected={selected.has(meeting.id)}
                        renaming={renaming === meeting.id}
                        actions={actions}
                        onExport={setExportIds}
                      />
                    ))}
                  </ul>
                </section>
              ))}
            </>
          )}
        </div>
      </div>

      {selecting && (
        <div className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center" style={{ paddingLeft: 'var(--af-sidebar-width, 16rem)' }}>
          <div className="pointer-events-auto flex animate-af-rise items-center gap-1.5 rounded-2xl border border-af-border-strong bg-af-elevated p-1.5 pl-4 shadow-lg">
            <span className="mr-2 text-[13px] font-medium tabular-nums text-af-text">{selected.size} selected</span>
            <Combobox
              value={null}
              open={moveOpen}
              onOpenChange={setMoveOpen}
              onChange={async (groupId, option) => {
                const ok = await moveMeetingsToGroup([...selected], groupId, option?.label);
                if (ok) setSelected(new Set());
              }}
              options={groupOptions(groups)}
              clearLabel="Remove from group"
              searchPlaceholder="Move to group…"
              onCreate={createGroupFromPicker}
              createLabel={(name) => `Create group “${name}”`}
              side="top"
              trigger={
                <Button variant="secondary" size="sm" aria-label="Move to group">
                  <FolderInput />
                  <span className="hidden pane-md:inline">Move to group</span>
                </Button>
              }
            />
            <Button variant="secondary" size="sm" onClick={() => setExportIds([...selected])}>
              <Download />
              Export
            </Button>
            <Button variant="danger-ghost" size="sm" onClick={() => setPendingDelete([...selected])}>
              <Trash2 />
              Delete
            </Button>
            <Button variant="ghost" size="icon-sm" onClick={() => setSelected(new Set())} aria-label="Clear selection">
              <X />
            </Button>
          </div>
        </div>
      )}

      <ExportMeetingsDialog open={exportIds !== null} onOpenChange={(next) => !next && setExportIds(null)} meetings={exportList} />

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(next) => !next && setPendingDelete(null)}
        variant="danger"
        title={pendingDelete && pendingDelete.length > 1 ? `Delete ${pendingDelete.length} meetings?` : 'Delete this meeting?'}
        description="The transcript, summary, notes, and action items are removed. Audio files stay in your recordings folder."
        confirmLabel="Delete"
        onConfirm={async () => {
          if (!pendingDelete) return;
          const deleted = await deleteMeetings(pendingDelete);
          if (deleted.length > 0) setSelected(new Set());
        }}
      />
    </div>
  );
}

const LibraryRow = memo(function LibraryRow({
  meeting,
  group,
  selected,
  renaming,
  actions,
  onExport,
}: {
  meeting: CurrentMeeting;
  group?: GroupSummary;
  // Invalidate retained rows when the local offset at their saved instant changes.
  timeZoneOffset?: number;
  selected: boolean;
  renaming: boolean;
  actions: MeetingListActions;
  onExport: (ids: string[]) => void;
}) {
  const date = parseDate(meeting.created_at);
  const when = date ? `${formatMonthDay(date)}, ${formatTime(date)}` : '';
  const duration = formatDuration(meeting.duration_seconds);
  const title = displayTitle(meeting.title, meeting.created_at);

  return (
    <li
      className={cn(
        'group/row grid cursor-pointer grid-cols-[1rem_minmax(0,1fr)_auto] items-center gap-3 border-b border-af-border px-3 transition-colors last:border-b-0 pane-md:grid-cols-[1rem_minmax(0,1fr)_minmax(6rem,18%)_8rem_3rem_1.75rem]',
        // Reserve both row heights explicitly. Chromium otherwise reuses a
        // previously visible row's wide height after a resize, changing the
        // scroll range as each two-line compact row enters the viewport.
        'h-[3.625rem] pane-md:h-12 [content-visibility:auto]',
        selected ? 'bg-af-accent/[0.12]' : 'hover:bg-af-hover focus-within:bg-af-hover',
      )}
      onClick={renaming ? undefined : (event) => actions.activate(meeting, event)}
    >
      <span onClick={(event) => event.stopPropagation()} className="flex items-center">
        <Checkbox
          checked={selected}
          onClick={(event) => {
            event.stopPropagation();
            actions.toggle(meeting.id, event.shiftKey);
          }}
          aria-label={selected ? `Deselect ${title}` : `Select ${title}`}
        />
      </span>

      <div className="min-w-0">
        <MeetingRowTitle meeting={meeting} title={title} actions={actions} renaming={renaming} />
        <p className="mt-0.5 truncate text-xs text-af-text-3 pane-md:hidden">
          {[when, duration, group?.name]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>

      <div className="hidden min-w-0 pane-md:block">{group && <GroupChip group={group} size="xs" />}</div>
      <span className="hidden truncate text-xs tabular-nums text-af-text-3 pane-md:block">{when}</span>
      <span className="hidden text-right text-xs tabular-nums text-af-text-3 pane-md:block">{duration}</span>

      <MeetingRowMenu meeting={meeting} title={title} actions={actions} onExport={onExport} />
    </li>
  );
});
