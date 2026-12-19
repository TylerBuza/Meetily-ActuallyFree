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
import { dateSection, dateSectionKey, formatDuration, formatMonthDay, formatTime, parseDate } from '@/lib/dates';
import { displayTitle } from '@/lib/meeting-titles';
import { deleteMeetings, moveMeetingsToGroup } from '@/lib/meeting-actions';
import { onWorkspaceChange, type GroupSummary } from '@/lib/workspace-api';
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
    t(meetings.length === 1 ? 'home.meetingCountOne' : 'home.meetingCountMany', { count: meetings.length }),
    totalDuration(meetings, t),
    groups.length > 0 ? t(groups.length === 1 ? 'home.groupCountOne' : 'home.groupCountMany', { count: groups.length }) : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="h-full overflow-y-auto scroll-pb-24 bg-af-panel">
      <div className="mx-auto w-full max-w-5xl px-5 pb-32 pt-5 pane-md:px-8 pane-md:pt-7">
        <PageHeader
            title={t('home.allMeetings')}
          description={meetingsStatus === 'ready' ? summaryLine : '\u00a0'}
          actions={
            <Button variant="secondary" size="sm" onClick={() => openImportDialog()}>
              <FileAudio />
              {t('home.importRecording')}
            </Button>
          }
        />

        <div className="mt-5 grid grid-cols-2 items-center gap-2 pane-md:grid-cols-4 pane-lg:grid-cols-[minmax(0,1.6fr)_repeat(2,minmax(0,1fr))_repeat(2,8.5rem)]">
          <div className="relative col-span-full min-w-0 pane-lg:col-auto">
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
            <SelectTrigger aria-label="Group">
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
              <SelectItem value="any">{t('home.anyTime')}</SelectItem>
              <SelectItem value="week">{t('home.pastWeek')}</SelectItem>
              <SelectItem value="month">{t('home.pastMonth')}</SelectItem>
              <SelectItem value="year">{t('home.pastYear')}</SelectItem>
            </SelectContent>
          </Select>
          <Select value={sort} onValueChange={(value) => setSort(value as Sort)}>
            <SelectTrigger aria-label="Sort">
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
              <div className="flex items-center gap-3 px-3 pb-1 text-xs font-medium text-af-text-3">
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
              {sections.map((section) => (
                 <section key={section.key} className="mt-3 first:mt-1">
                  <h2 className="px-3 pb-1.5 text-xs font-semibold text-af-text-2">
                     {sort === 'longest' ? t('home.longestFirst') : section.date ? dateSection(section.date, section.now, locale) : t('home.undated')}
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
                <Button variant="secondary" size="sm" aria-label="Move to group">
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

      <ExportMeetingsDialog open={exportIds !== null} onOpenChange={(next) => !next && setExportIds(null)} meetings={exportList} />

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
  const { locale, t } = useI18n();
  const date = parseDate(meeting.created_at);
  const when = date ? t('dates.dateWithTime', { day: formatMonthDay(date, locale), time: formatTime(date, locale) }) : '';
  const duration = formatDuration(meeting.duration_seconds, locale);
  const title = displayTitle(meeting.title, meeting.created_at, t('common.untitledMeeting'));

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
        aria-label={t(selected ? 'home.deselectNamed' : 'home.selectNamed', { title })}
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
