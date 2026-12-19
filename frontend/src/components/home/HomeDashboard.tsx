'use client';

/**
 * Idle recorder: a clock, upcoming or recent meetings and open action items.
 * The two lists share a surface and stack when the workspace narrows.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { CalendarClock, Circle, History, ListChecks, Mic, type LucideIcon } from 'lucide-react';
import { useWorkspace } from '@/contexts/WorkspaceContext';
import { useSidebar } from '@/components/Sidebar/SidebarProvider';
import { usePermissionCheck } from '@/hooks/usePermissionCheck';
import { PermissionWarning } from '@/components/PermissionWarning';
import { listActionItems, onWorkspaceChange, type ActionItem } from '@/lib/workspace-api';
import { upcomingGroupMeetings } from '@/lib/schedule';
import { formatLongDate, formatRelativeFuture, formatWhen, parseDate } from '@/lib/dates';
import { displayTitle } from '@/lib/meeting-titles';
import { groupColorVar } from '@/lib/group-colors';
import { launchRecording } from '@/lib/recording-launch';
import { useI18n } from '@/i18n';

const LIST_LENGTH = 3;

/** Re-renders on the minute so the clock and relative times stay true. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let timer = 0;
    const tick = () => {
      setNow(new Date());
      timer = window.setTimeout(tick, 60_000 - (Date.now() % 60_000));
    };
    timer = window.setTimeout(tick, 60_000 - (Date.now() % 60_000));
    return () => window.clearTimeout(timer);
  }, []);
  return now;
}

function Column({ title, icon: Icon, count, children }: {
  title: string;
  icon: LucideIcon;
  count?: number;
  children: React.ReactNode;
}) {
  return (
    <section className="min-w-0 p-3 pane-md:p-5">
      <h2 className="mb-1 flex items-center gap-2 px-2 text-sm font-semibold text-af-text pane-md:mb-3">
        <Icon aria-hidden className="h-[17px] w-[17px] text-af-accent" />
        {title}
        {count != null && count > 0 && (
          <span className="rounded-md bg-af-accent/10 px-1.5 text-xs font-medium tabular-nums text-af-accent">{count}</span>
        )}
      </h2>
      <ul>{children}</ul>
    </section>
  );
}

const rowClass =
  'group/row flex min-w-0 items-start gap-2.5 rounded-md px-2 py-2 text-[13px] leading-5 text-af-text-2 hover:bg-af-hover hover:text-af-text focus-visible:bg-af-hover';

function useOpenItems() {
  const [items, setItems] = useState<ActionItem[] | null>(null);
  const load = useCallback(async () => {
    try {
      setItems(await listActionItems({ openOnly: true, limit: 60 }));
    } catch {
      setItems([]);
    }
  }, []);
  useEffect(() => {
    void load();
    return onWorkspaceChange(['actions', 'meetings', 'people'], () => void load());
  }, [load]);
  return items;
}

export function HomeDashboard() {
  const { locale, t } = useI18n();
  const now = useNow();
  const { groups } = useWorkspace();
  const { meetings, meetingsStatus, refetchMeetings } = useSidebar();
  const openItems = useOpenItems();
  const { hasMicrophone, hasSystemAudio, systemAudioPermission, isChecking, requestPermissions } = usePermissionCheck();

  const upcoming = useMemo(
    () =>
      upcomingGroupMeetings(
        groups,
        meetings.map((meeting) => ({ groupId: meeting.group_id, startedAt: meeting.created_at ?? '' })),
        now,
      ).slice(0, LIST_LENGTH),
    [groups, meetings, now],
  );
  const recent = useMemo(
    () => [...meetings].sort((a, b) => (b.created_at ?? '').localeCompare(a.created_at ?? '')).slice(0, LIST_LENGTH),
    [meetings],
  );

  const time = new Intl.DateTimeFormat(locale === 'zh-CN' ? locale : undefined, {
    hour: 'numeric', minute: '2-digit',
  }).formatToParts(now);
  const date = formatLongDate(now, locale);
  const hasHistory = meetings.length > 0;

  return (
    <div className="h-full overflow-y-auto scroll-pb-32">
      <div className="mx-auto flex min-h-full w-full max-w-[54rem] flex-col px-5 pb-32 pt-[clamp(1rem,5vh,3rem)] pane-md:px-8 pane-md:pt-[clamp(2rem,10vh,6rem)]">
        {!isChecking && (
          <PermissionWarning
            hasMicrophone={hasMicrophone}
            hasSystemAudio={hasSystemAudio}
            systemAudioPermission={systemAudioPermission}
            onRecheck={requestPermissions}
            isRechecking={isChecking}
            className="mb-10"
          />
        )}

        <div className="text-center">
          <h1 className="text-[clamp(2.5rem,7vh,4rem)] font-light leading-none tracking-[-0.05em] text-af-text tabular-nums pane-md:text-[clamp(3.5rem,9vh,5rem)]">
            {time.map(({ type, value }, index) => type === 'dayPeriod'
              ? <span key={index} className="text-[0.44em] font-medium tracking-tight text-af-text-3">{value}</span>
              : value)}
          </h1>
          <p className="mt-2 text-sm text-af-text-3 pane-md:text-base">{date}</p>
        </div>

        {meetingsStatus === 'loading' ? (
          <div className="af-skeleton mt-5 h-44 rounded-2xl pane-md:mt-10" aria-busy="true" aria-label="Loading meetings" />
        ) : meetingsStatus === 'error' ? (
          <p role="alert" className="mt-10 text-center text-sm text-af-text-3">
            Couldn’t load meetings.{' '}
            <button type="button" onClick={refetchMeetings} className="text-af-accent hover:underline">Retry</button>
          </p>
        ) : hasHistory ? (
          <div className="mt-5 grid divide-y divide-af-border rounded-2xl border border-af-border bg-af-panel-2/50 pane-md:mt-10 pane-md:grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)] pane-md:divide-x pane-md:divide-y-0">
            {upcoming.length > 0 ? (
              <Column title={t('home.upNext')} icon={CalendarClock}>
                {upcoming.map(({ group, at }) => {
                  const soon = at.getTime() - now.getTime() <= 10 * 60_000;
                  const scheduled = at.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
                  return (
                    <li key={group.id}>
                      <button
                        type="button"
                        onClick={() => launchRecording(() => undefined, { group: { id: group.id, name: group.name } })}
                        className={`${rowClass} w-full text-left`}
                    title={t('home.recordGroupMeeting', { group: group.name })}
                        aria-label={`Record a ${group.name} meeting, ${scheduled}`}
                      >
                        <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: groupColorVar(group.color) }} />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-af-text">{group.name}</span>
                          <span className="mt-0.5 block text-xs leading-relaxed text-af-text-3">
                          {scheduled} · <span className={soon ? 'font-medium text-af-accent' : undefined}>{soon ? t('home.now') : formatRelativeFuture(at, now, locale)}</span>
                          </span>
                        </span>
                        <span className="grid h-7 w-7 shrink-0 place-items-center self-center rounded-full bg-af-record/10 text-af-record group-hover/row:bg-af-record-fill group-hover/row:text-white">
                          <Mic className="h-4 w-4" />
                        </span>
                      </button>
                    </li>
                  );
                })}
              </Column>
            ) : (
              <Column title={t('home.recent')} icon={History}>
                {recent.map((meeting) => {
                  const started = parseDate(meeting.created_at);
                  return (
                    <li key={meeting.id}>
                      <Link href={`/meeting-details?id=${encodeURIComponent(meeting.id)}`} className={rowClass} title={displayTitle(meeting.title, meeting.created_at)}>
                        <span className="min-w-0 flex-1 truncate font-medium">{displayTitle(meeting.title, meeting.created_at)}</span>
                        <span className="shrink-0 text-xs leading-5 text-af-text-3">{started ? formatWhen(started, now, locale) : ''}</span>
                      </Link>
                    </li>
                  );
                })}
              </Column>
            )}

              <Column title={t('home.openActionItems')} icon={ListChecks} count={openItems?.length}>
              {openItems === null ? null : openItems.length === 0 ? (
                <li className="px-2 py-2 text-[13px] text-af-text-3">Nothing open</li>
              ) : (
                openItems.slice(0, LIST_LENGTH).map((item) => {
                  const params = new URLSearchParams({ id: item.meetingId });
                  if (item.transcriptId) params.set('t', item.transcriptId);
                  if (item.audioTime != null) params.set('ts', String(Math.floor(item.audioTime)));
                  // Like OwnerChip, preserve literal names (including contacts named "You").
                  const self = !item.personId && item.personName == null && item.ownerLabel === 'You';
                  const owner = self ? t('home.you') : item.personName ?? item.ownerLabel;
                  return (
                    <li key={item.id}>
                      <Link href={`/meeting-details?${params.toString()}`} className={rowClass} title={`${item.text} · ${displayTitle(item.meetingTitle, item.meetingCreatedAt)}`}>
                        <Circle aria-hidden className="mt-1 h-3 w-3 shrink-0 text-af-text-4 group-hover/row:text-af-accent" />
                        <span className="line-clamp-2 min-w-0 flex-1 break-words">{item.text}</span>
                        {owner && <span className="max-w-[26%] truncate text-xs leading-5 text-af-text-3">{owner}</span>}
                      </Link>
                    </li>
                  );
                })
              )}
            </Column>
          </div>
        ) : (
          <p className="af-appear mx-auto mt-14 max-w-sm text-center text-[13px] leading-relaxed text-af-text-3">
            {t('home.emptyDashboard')}
          </p>
        )}
      </div>
    </div>
  );
}
