'use client';

/**
 * Every meeting in one list: search, filter by group, contact and date, sort,
 * and act on many at once (move to a group, export, delete). Built for people
 * with a long history who want to sort it into groups.
 *
 * `/meetings?person=<id>` opens it filtered to one contact.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowUpRight,
  Check,
  Download,
  FileAudio,
  FolderInput,
  Layers,
  Library,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useSidebar, type CurrentMeeting } from '@/components/Sidebar/SidebarProvider';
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
import { createGroupFromPicker, GroupChip, GroupDot, groupOptions } from '@/components/groups/GroupBits';
import { openGroupEditor } from '@/components/groups/GroupEditor';
import { ExportMeetingsDialog } from '@/components/meetings/ExportMeetingsDialog';
import { dateSection, dateSectionKey, formatDuration, formatMonthDay, formatTime, parseDate } from '@/lib/dates';
import { isComposing } from '@/lib/keyboard';
import { displayTitle } from '@/lib/meeting-titles';
import { deleteMeetings, moveMeetingsToGroup, renameMeeting } from '@/lib/meeting-actions';
import { onWorkspaceChange } from '@/lib/workspace-api';
import type { PersonProfile } from '@/types';
import { useI18n, type I18nContextValue } from '@/i18n';

type Sort = 'newest' | 'oldest' | 'longest';
type Range = 'any' | 'week' | 'month' | 'year';

const RANGE_DAYS: Record<Range, number | null> = { any: null, week: 7, month: 31, year: 366 };
const ALL_GROUPS = '__all__';
const NO_GROUP = '__none__';

function totalDuration(meetings: CurrentMeeting[], t: I18nContextValue['t']): string {
  const seconds = meetings.reduce((sum, meeting) => sum + (meeting.duration_seconds ?? 0), 0);
  const hours = Math.floor(seconds / 3600);
  if (hours >= 1) return t(hours === 1 ? 'home.hoursRecordedOne' : 'home.hoursRecordedMany', { count: hours });
  const minutes = Math.round(seconds / 60);
  return minutes > 0 ? t('home.minutesRecorded', { count: minutes }) : '';
}

export default function MeetingsPage() {
  const { locale, t } = useI18n();
  const router = useRouter();
  const { meetings, setCurrentMeeting, currentMeeting } = useSidebar();
  const { groups, groupById, people } = useWorkspace();
  const { openImportDialog } = useImportDialog();

  const [query, setQuery] = useState('');
  const [groupFilter, setGroupFilter] = useState<string>(ALL_GROUPS);
  const [personFilter, setPersonFilter] = useState<string | null>(null);
  // Meetings where the chosen contact is a named speaker; null while loading.
  const [personMeetings, setPersonMeetings] = useState<Set<string> | null>(null);
  const [range, setRange] = useState<Range>('any');
  const [sort, setSort] = useState<Sort>('newest');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string[] | null>(null);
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
          description: [
            person.role,
            person.company,
            t(person.meetingCount === 1 ? 'home.meetingCountOne' : 'home.meetingCountMany', { count: person.meetingCount }),
          ]
            .filter(Boolean)
            .join(' · '),
          keywords: [person.company ?? '', person.role ?? '', person.email ?? ''].filter(Boolean),
          icon: <Avatar name={person.displayName} size="xs" />,
        })),
    [people, personFilter, t],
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

  // Translate the heading at render time. Regrouping on a language change
  // (especially over midnight) would unmount an inline rename and lose its draft.
  const sections = useMemo(() => {
    const now = new Date();
    if (sort === 'longest') return [{ key: 'longest', date: null, now, meetings: filtered }];
    const map = new Map<string, { key: string; date: Date | null; now: Date; meetings: CurrentMeeting[] }>();
    for (const meeting of filtered) {
      const date = parseDate(meeting.created_at);
      const key = date ? dateSectionKey(date, now) : 'undated';
      const section = map.get(key);
      if (section) section.meetings.push(meeting);
      else map.set(key, { key, date, now, meetings: [meeting] });
    }
    return [...map.values()];
  }, [filtered, sort]);

  const orderedIds = useMemo(() => filtered.map((meeting) => meeting.id), [filtered]);
  // Shift-click needs the current order, but changing the filter shouldn't
  // replace every unchanged row's event handlers.
  const selectionOrder = useRef(orderedIds);
  useEffect(() => { selectionOrder.current = orderedIds; }, [orderedIds]);
  const selecting = selected.size > 0;
  const filtersActive = query.trim() !== '' || groupFilter !== ALL_GROUPS || personFilter !== null || range !== 'any';

  // Keep only selections that still exist in the library.
  useEffect(() => {
    const alive = new Set(meetings.map((meeting) => meeting.id));
    setSelected((current) => {
      const next = new Set([...current].filter((id) => alive.has(id)));
      return next.size === current.size ? current : next;
    });
  }, [meetings]);

  useEffect(() => {
    if (!selecting) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isComposing(event)) setSelected(new Set());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selecting]);

  const toggle = useCallback(
    (id: string, range: boolean) => {
      const previous = anchor.current;
      const order = selectionOrder.current;
      anchor.current = id;
      setSelected((current) => {
        const next = new Set(current);
        if (range && previous) {
          const from = order.indexOf(previous);
          const to = order.indexOf(id);
          if (from !== -1 && to !== -1) {
            const [lo, hi] = from < to ? [from, to] : [to, from];
            for (let index = lo; index <= hi; index++) next.add(order[index]);
            return next;
          }
        }
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    },
    [],
  );

  const open = useCallback((meeting: CurrentMeeting) => {
    setCurrentMeeting({ id: meeting.id, title: meeting.title });
    router.push(`/meeting-details?id=${encodeURIComponent(meeting.id)}`);
  }, [router, setCurrentMeeting]);

  const finishRename = useCallback(async (meeting: CurrentMeeting, title: string | null) => {
    setRenaming(null);
    if (title !== null && title.trim() && title.trim() !== meeting.title) {
      const ok = await renameMeeting(meeting.id, title);
      if (ok && currentMeeting?.id === meeting.id) setCurrentMeeting({ id: meeting.id, title: title.trim() });
    }
  }, [currentMeeting?.id, setCurrentMeeting]);

  const clearFilters = () => {
    setQuery('');
    setGroupFilter(ALL_GROUPS);
    choosePerson(null);
    setRange('any');
  };

  const exportList = (ids: string[]) =>
    meetings
      .filter((meeting) => ids.includes(meeting.id))
      .map((meeting) => ({ ...meeting, groupName: groupById(meeting.group_id)?.name ?? null }));

  const summaryLine = [
    t(meetings.length === 1 ? 'home.meetingCountOne' : 'home.meetingCountMany', { count: meetings.length }),
    totalDuration(meetings, t),
    groups.length > 0 ? t(groups.length === 1 ? 'home.groupCountOne' : 'home.groupCountMany', { count: groups.length }) : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="h-full overflow-y-auto bg-af-panel">
      <div className="mx-auto w-full max-w-5xl px-8 pb-32 pt-10 animate-af-rise">
        <PageHeader
          title={t('home.allMeetings')}
          description={summaryLine}
          actions={
            <Button variant="secondary" size="sm" onClick={() => openImportDialog()}>
              <FileAudio />
              {t('home.importRecording')}
            </Button>
          }
        />

        <div className="mt-6 flex flex-wrap items-center gap-2">
          <div className="relative min-w-[14rem] flex-1">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-af-text-4" />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={t('home.filterByTitleOrGroup')}
              className="pl-9"
              aria-label={t('home.filterMeetings')}
            />
          </div>
          <Select value={groupFilter} onValueChange={setGroupFilter}>
            <SelectTrigger className="w-44" aria-label={t('home.groupLabel')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL_GROUPS}>{t('home.allGroups')}</SelectItem>
              <SelectItem value={NO_GROUP}>{t('home.notInAGroup')}</SelectItem>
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
            placeholder={t('home.anyone')}
            clearLabel={t('home.anyone')}
            searchPlaceholder={t('home.findContact')}
            emptyText={t('home.noContactsWithMeetings')}
            triggerClassName="w-44 text-af-text"
            aria-label={t('home.contactLabel')}
          />
          <Select value={range} onValueChange={(value) => setRange(value as Range)}>
            <SelectTrigger className="w-36" aria-label={t('home.dateRange')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="any">{t('home.anyTime')}</SelectItem>
              <SelectItem value="week">{t('home.pastWeek')}</SelectItem>
              <SelectItem value="month">{t('home.pastMonth')}</SelectItem>
              <SelectItem value="year">{t('home.pastYear')}</SelectItem>
            </SelectContent>
          </Select>
          <Select value={sort} onValueChange={(value) => setSort(value as Sort)}>
            <SelectTrigger className="w-36" aria-label={t('home.sortLabel')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="newest">{t('home.newestFirst')}</SelectItem>
              <SelectItem value="oldest">{t('home.oldestFirst')}</SelectItem>
              <SelectItem value="longest">{t('home.longestFirst')}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        <div className="mt-5">
          {meetings.length === 0 ? (
            <EmptyState
              icon={<Library />}
              title={t('home.noMeetingsYet')}
              description={t('home.noMeetingsYetDescription')}
              action={
                <div className="flex gap-2">
                  <Button onClick={() => router.push('/')}>{t('home.startRecording')}</Button>
                  <Button variant="secondary" onClick={() => openImportDialog()}>
                    {t('home.importRecording')}
                  </Button>
                </div>
              }
            />
          ) : personLoading ? (
            <div className="space-y-2" aria-busy="true">
              <div className="af-skeleton h-12 rounded-xl" />
              <div className="af-skeleton h-12 rounded-xl" />
              <div className="af-skeleton h-12 rounded-xl" />
            </div>
          ) : filtered.length === 0 ? (
            <EmptyState
              icon={<Search />}
              title={t('home.noMeetingsMatch')}
              description={t('home.noMeetingsMatchDescription')}
              action={
                <Button variant="secondary" onClick={clearFilters}>
                  {t('home.clearFilters')}
                </Button>
              }
            />
          ) : (
            <>
              <div className="flex items-center gap-3 px-3 pb-1 text-[11px] font-medium text-af-text-4">
                <Checkbox
                  checked={selected.size > 0 && orderedIds.every((id) => selected.has(id)) ? true : selected.size > 0 ? 'indeterminate' : false}
                  onCheckedChange={(checked) => setSelected(checked === true ? new Set(orderedIds) : new Set())}
                  aria-label={t('home.selectAllShown')}
                />
                <span className="flex-1">
                  {filtersActive
                    ? t('home.shownOfTotal', { shown: filtered.length, total: meetings.length })
                    : t(filtered.length === 1 ? 'home.meetingCountOne' : 'home.meetingCountMany', { count: filtered.length })}
                </span>
                {filtersActive && (
                  <button type="button" onClick={clearFilters} className="rounded px-1.5 py-0.5 transition-colors hover:bg-af-hover hover:text-af-text-2">
                    {t('home.clearFilters')}
                  </button>
                )}
              </div>
              {sections.map((section, sectionIndex) => (
                <section key={section.key} className="mt-3 first:mt-1">
                  <h2 className="px-3 pb-1 text-[11px] font-semibold uppercase tracking-[0.08em] text-af-text-4">
                    {sort === 'longest' ? t('home.longestFirst') : section.date ? dateSection(section.date, section.now, locale) : t('home.undated')}
                    <span className="ml-2 font-normal normal-case tracking-normal tabular-nums">{section.meetings.length}</span>
                  </h2>
                  <ul className="af-appear overflow-hidden rounded-xl border border-af-border bg-af-panel-2/40" style={{ '--af-i': sectionIndex } as React.CSSProperties}>
                    {section.meetings.map((meeting) => (
                      <LibraryRow
                        key={meeting.id}
                        meeting={meeting}
                        timeZoneOffset={parseDate(meeting.created_at)?.getTimezoneOffset()}
                        selected={selected.has(meeting.id)}
                        selecting={selecting}
                        renaming={renaming === meeting.id}
                        onToggle={toggle}
                        onOpen={open}
                        onRenameStart={setRenaming}
                        onRenameEnd={finishRename}
                        onExport={setExportIds}
                        onDelete={setPendingDelete}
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
          <div className="pointer-events-auto flex animate-af-rise items-center gap-1.5 rounded-2xl border border-af-border-strong bg-af-elevated/95 p-1.5 pl-4 shadow-2xl backdrop-blur-xl">
            <span className="mr-2 text-[13px] font-medium tabular-nums text-af-text">{t('home.selectedCount', { count: selected.size })}</span>
            <Combobox
              value={null}
              open={moveOpen}
              onOpenChange={setMoveOpen}
              onChange={async (groupId, option) => {
                const ok = await moveMeetingsToGroup([...selected], groupId, option?.label);
                if (ok) setSelected(new Set());
              }}
              options={groupOptions(groups, t)}
              clearLabel={t('home.removeFromGroup')}
              searchPlaceholder={t('home.moveToGroupEllipsis')}
              onCreate={createGroupFromPicker}
              createLabel={(name) => t('home.createGroupNamed', { name })}
              side="top"
              trigger={
                <Button variant="secondary" size="sm">
                  <FolderInput />
                  {t('home.moveToGroup')}
                </Button>
              }
            />
            <Button variant="secondary" size="sm" onClick={() => setExportIds([...selected])}>
              <Download />
              {t('home.export')}
            </Button>
            <Button variant="danger-ghost" size="sm" onClick={() => setPendingDelete([...selected])}>
              <Trash2 />
              {t('common.delete')}
            </Button>
            <Button variant="ghost" size="icon-sm" onClick={() => setSelected(new Set())} aria-label={t('home.clearSelection')}>
              <X />
            </Button>
          </div>
        </div>
      )}

      <ExportMeetingsDialog open={exportIds !== null} onOpenChange={(next) => !next && setExportIds(null)} meetings={exportList(exportIds ?? [])} />

      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(next) => !next && setPendingDelete(null)}
        variant="danger"
        title={pendingDelete && pendingDelete.length > 1 ? t('home.deleteMeetingsTitle', { count: pendingDelete.length }) : t('home.deleteMeetingTitle')}
        description={t('home.deleteMeetingDescription')}
        confirmLabel={t('common.delete')}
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
  selected,
  selecting,
  renaming,
  onToggle,
  onOpen,
  onRenameStart,
  onRenameEnd,
  onExport,
  onDelete,
}: {
  meeting: CurrentMeeting;
  // Part of memo's comparison. Use the offset at this meeting: two zones
  // with the same offset today may have differed when it was recorded.
  timeZoneOffset: number | undefined;
  selected: boolean;
  selecting: boolean;
  renaming: boolean;
  onToggle: (id: string, range: boolean) => void;
  onOpen: (meeting: CurrentMeeting) => void;
  onRenameStart: (id: string) => void;
  onRenameEnd: (meeting: CurrentMeeting, title: string | null) => void;
  onExport: (ids: string[]) => void;
  onDelete: (ids: string[]) => void;
}) {
  const { groups, groupById } = useWorkspace();
  const { locale, t } = useI18n();
  const group = groupById(meeting.group_id);
  const date = parseDate(meeting.created_at);
  // Both row layouts use a month and day, even for older meetings.
  const day = date ? formatMonthDay(date, locale) : '';
  const duration = formatDuration(meeting.duration_seconds, locale);
  const title = displayTitle(meeting.title, meeting.created_at, t('common.untitledMeeting'));
  const [draft, setDraft] = useState(meeting.title);

  useEffect(() => {
    if (renaming) setDraft(meeting.title);
  }, [renaming, meeting.title]);

  return (
    <li
      className={cn(
        'group/row grid cursor-pointer grid-cols-[1.25rem_minmax(0,1fr)_auto] items-center gap-3 border-b border-af-border px-3 py-2.5 transition-colors last:border-b-0 sm:grid-cols-[1.25rem_minmax(0,1fr)_10rem_9rem_3.5rem_1.75rem]',
        selected ? 'bg-af-accent/[0.1]' : 'hover:bg-af-hover/70',
      )}
      onClick={(event) => {
        if (renaming) return;
        if (event.shiftKey || event.metaKey || event.ctrlKey || selecting) onToggle(meeting.id, event.shiftKey);
        else onOpen(meeting);
      }}
      onDoubleClick={(event) => {
        event.preventDefault();
        onRenameStart(meeting.id);
      }}
    >
      <span onClick={(event) => event.stopPropagation()} className="flex items-center">
        <Checkbox
          checked={selected}
          onClick={(event) => {
            event.stopPropagation();
            onToggle(meeting.id, event.shiftKey);
          }}
          aria-label={t(selected ? 'home.deselectNamed' : 'home.selectNamed', { title })}
          className={cn('transition-opacity', selecting || selected ? 'opacity-100' : 'opacity-40 group-hover/row:opacity-100')}
        />
      </span>

      <div className="min-w-0">
        {renaming ? (
          <input
            autoFocus
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onClick={(event) => event.stopPropagation()}
            onKeyDown={(event) => {
              if (isComposing(event)) return;
              if (event.key === 'Enter') onRenameEnd(meeting, draft);
              if (event.key === 'Escape') onRenameEnd(meeting, null);
            }}
            onBlur={() => onRenameEnd(meeting, draft)}
            aria-label={t('home.meetingTitleLabel')}
            className="af-bare h-7 w-full rounded-md !border !border-af-accent !bg-af-panel-2 px-2 text-[13px] text-af-text outline-none"
          />
        ) : (
          <p className="truncate text-[13px] font-medium text-af-text" title={title}>
            {title}
          </p>
        )}
        <p className="truncate text-[11px] text-af-text-4 sm:hidden">
          {[group?.name, day, duration]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>

      <div className="hidden min-w-0 sm:block">{group && <GroupChip group={group} size="xs" />}</div>
      <span className="hidden truncate text-xs tabular-nums text-af-text-3 sm:block">
          {date ? t('dates.dateWithTime', { day, time: formatTime(date, locale) }) : ''}
      </span>
      <span className="hidden text-right text-xs tabular-nums text-af-text-3 sm:block">{duration}</span>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            onClick={(event) => event.stopPropagation()}
            aria-label={t('home.actionsFor', { title })}
            className="flex h-7 w-7 items-center justify-center rounded-md text-af-text-3 opacity-0 transition-[opacity,background-color] hover:bg-af-active hover:text-af-text focus-visible:opacity-100 group-hover/row:opacity-100 data-[state=open]:bg-af-active data-[state=open]:opacity-100"
          >
            <MoreHorizontal className="h-4 w-4" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52" onClick={(event) => event.stopPropagation()}>
          <DropdownMenuItem onSelect={() => onOpen(meeting)}>
            <ArrowUpRight />
            {t('home.open')}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onRenameStart(meeting.id)}>
            <Pencil />
            {t('common.rename')}
          </DropdownMenuItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Layers />
              {t('home.moveToGroup')}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent className="max-h-72 w-56 overflow-y-auto">
              {groups.map((entry) => (
                <DropdownMenuItem key={entry.id} onSelect={() => moveMeetingsToGroup([meeting.id], entry.id, entry.name)}>
                  <GroupDot color={entry.color} />
                  <span className="truncate">{entry.name}</span>
                  {meeting.group_id === entry.id && <Check className="ml-auto !text-af-accent" />}
                </DropdownMenuItem>
              ))}
              {groups.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuItem onSelect={() => openGroupEditor({ assignMeetingIds: [meeting.id] })}>
                <Plus />
                {t('home.newGroupEllipsis')}
              </DropdownMenuItem>
              {meeting.group_id && (
                <DropdownMenuItem onSelect={() => moveMeetingsToGroup([meeting.id], null)}>
                  <X />
                  {t('home.removeFromGroup')}
                </DropdownMenuItem>
              )}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuItem onSelect={() => onExport([meeting.id])}>
            <Download />
            {t('home.exportEllipsis')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="danger" onSelect={() => onDelete([meeting.id])}>
            <Trash2 />
            {t('home.deleteEllipsis')}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </li>
  );
});
