import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, mock, test } from 'bun:test';
import type { CurrentMeeting } from '@/components/Sidebar/SidebarProvider';
import { I18nProvider, LOCALE_STORAGE_KEY, type Locale } from '@/i18n';
import { dateSection, formatShortDate, formatTime, formatWeekdayDate, formatWhen, parseDate } from '@/lib/dates';

const empty = () => null;
const router = { push: mock((_url: string) => {}) };
const meetings: CurrentMeeting[] = [];
const workspace = { groups: [], people: [], groupById: empty };
const sidebar = { meetings, meetingsStatus: 'ready', setCurrentMeeting: mock((_meeting: CurrentMeeting) => {}) };
let rowRenders = 0;
function Checkbox(props: { 'aria-label': string }) {
  if (!['Select all shown', '全选当前结果'].includes(props['aria-label'])) rowRenders++;
  return null;
}
mock.module('next/navigation', () => ({ useRouter: () => router }));
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => sidebar }));
mock.module('@/contexts/ImportDialogContext', () => ({ useImportDialog: () => ({}) }));
mock.module('@/contexts/WorkspaceContext', () => ({ useWorkspace: () => workspace }));
mock.module('@/lib/meeting-actions', () => ({ moveMeetingsToGroup: empty, deleteMeetings: empty, renameMeeting: empty }));
mock.module('@/components/meetings/ExportMeetingsDialog', () => ({ ExportMeetingsDialog: empty }));
mock.module('@/components/ui/confirm-dialog', () => ({ ConfirmDialog: empty }));
mock.module('@/components/ui/combobox', () => ({ Combobox: empty }));
mock.module('@/components/ui/checkbox', () => ({ Checkbox }));
mock.module('@/components/ui/select', () => ({
  Select: empty, SelectContent: empty, SelectItem: empty, SelectTrigger: empty, SelectValue: empty,
}));
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: empty, DropdownMenuContent: empty, DropdownMenuItem: empty, DropdownMenuSeparator: empty,
  DropdownMenuSub: empty, DropdownMenuSubContent: empty, DropdownMenuSubTrigger: empty, DropdownMenuTrigger: empty,
}));
mock.module('@/components/groups/GroupEditor', () => ({ openGroupEditor: empty }));
mock.module('@/components/groups/GroupBits', () => ({
  GroupDot: empty, GroupChip: empty, createGroupFromPicker: empty, groupOptions: () => [],
}));
const { default: MeetingsPage } = await import('@/app/meetings/page');

let root: ReactTestRenderer;
function mount() {
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: Object.assign(new EventTarget(), { location: { search: '' } }),
  });
  act(() => { root = create(<I18nProvider><MeetingsPage /></I18nProvider>); });
}
function switchWindow(locale: Locale) {
  act(() => { window.dispatchEvent(Object.assign(new Event('storage'), { key: LOCALE_STORAGE_KEY, newValue: locale })); });
}
afterEach(() => {
  act(() => root?.unmount());
  meetings.length = 0;
  Reflect.deleteProperty(globalThis, 'window');
});

test('date shapes follow the supplied local year, weekday and time, including invalid dates', () => {
  const now = new Date(2026, 6, 12, 9);
  for (const year of [2025, 2026, 2025]) {
    const date = new Date(year, 2, 2, 14, 5);
    const includeYear = year === 2026 ? undefined : 'numeric';
    expect(dateSection(date, now)).toBe(date.toLocaleDateString(undefined, { month: 'long', year: includeYear }));
    expect(formatShortDate(date, now)).toBe(date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: includeYear }));
    expect(formatWeekdayDate(date, !!includeYear)).toBe(date.toLocaleDateString(undefined, {
      weekday: 'short', month: 'short', day: 'numeric', year: includeYear,
    }));
    expect(formatTime(date)).toBe(date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }));
  }
  const recent = new Date(2026, 6, 8, 14, 5);
  expect(formatWhen(recent, now)).toBe(`${recent.toLocaleDateString(undefined, { weekday: 'long' })}, ${formatTime(recent)}`);
  expect(dateSection(new Date(2026, 6, 11), now)).toBe('Yesterday');
  expect(parseDate('invalid')).toBeNull();
  const invalid = new Date(NaN);
  for (const format of [formatShortDate, dateSection, formatTime]) expect(format(invalid)).toBe('Invalid Date');
  expect(formatWhen(invalid)).toBe('Invalid Date, Invalid Date');
});

test('library dates omit the year in both row layouts even for prior years; invalid dates are undated', () => {
  const date = new Date(2010, 2, 2, 14, 5);
  meetings.push({ id: 'old', title: 'Old', created_at: date.toISOString() }, { id: 'bad', title: 'Bad', created_at: 'bad' });
  mount();
  const day = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const row = root.root.findAllByType('li').find(item =>
    item.findAllByType('button').some(button => button.props.title === 'Old'),
  )!;
  expect(row.findByType('p').children).toEqual([`${day}, ${formatTime(date)}`]);
  expect(row.findAllByType('span').some(span => span.children[0] === `${day}, ${formatTime(date)}`)).toBe(true);
  expect(root.root.findAllByType('h2').some(heading => heading.children[0] === 'Undated')).toBe(true);
  expect(JSON.stringify(root.toJSON())).not.toContain('Invalid Date');
});

test('filtering after a zone change keeps retained and remounted library dates consistent', () => {
  const original = process.env.TZ;
  const systemZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const created_at = '2022-07-14T02:30:00Z';
  const filter = (value: string) => act(() => {
    root.root.findByProps({ 'aria-label': 'Filter meetings' }).props.onChange({ target: { value } });
  });
  try {
    process.env.TZ = 'UTC';
    meetings.push({ id: 'a', title: 'Keep', created_at }, { id: 'b', title: 'Other', created_at });
    mount();
    filter('keep');
    process.env.TZ = 'America/Los_Angeles';
    filter('');
    expect(root.root.findAllByType('li')).toHaveLength(2);
    const date = new Date(created_at);
    const day = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    for (const row of root.root.findAllByType('li')) {
      expect(row.findByType('p').children).toEqual([`${day}, ${time}`]);
      expect(row.findAllByType('span').some(span => span.children[0] === `${day}, ${time}`)).toBe(true);
    }
  } finally {
    process.env.TZ = original ?? systemZone;
    if (original === undefined) {
      new Date().getTimezoneOffset();
      delete process.env.TZ;
    }
  }
});

test('filtering 500 dated meetings has bounded formatter construction', () => {
  for (let i = 0; i < 500; i++) {
    meetings.push({ id: String(i), title: `Planning ${i}`, created_at: new Date(2022, 0, i + 1, 11).toISOString() });
  }
  const { DateTimeFormat } = Intl;
  const { toLocaleDateString, toLocaleTimeString } = Date.prototype;
  let constructions = 0;
  // Date.toLocale* constructs its formatter inside the runtime, bypassing the JS constructor.
  Intl.DateTimeFormat = new Proxy(DateTimeFormat, {
    construct(target, args) { constructions++; return Reflect.construct(target, args); },
  });
  Date.prototype.toLocaleDateString = function (...args) { constructions++; return Reflect.apply(toLocaleDateString, this, args); };
  Date.prototype.toLocaleTimeString = function (...args) { constructions++; return Reflect.apply(toLocaleTimeString, this, args); };
  try {
    mount();
    rowRenders = 0;
    const input = root.root.findByProps({ 'aria-label': 'Filter meetings' });
    const samples: number[] = [];
    const measure = !!process.env.MEETILY_MEASURE_UI;
    for (let i = 0; i < (measure ? 11 : 2); i++) {
      const start = performance.now();
      act(() => input.props.onChange({ target: { value: i % 2 ? 'Plan' : 'Planning' } }));
      samples.push(performance.now() - start);
    }
    if (measure) console.log('500-row filter ms (2 warm-ups, 9 samples):', samples, 'formatters including mount:', constructions);
    expect(root.root.findAllByType('li')).toHaveLength(500);
    expect(constructions).toBeLessThanOrEqual(4);
    expect(rowRenders).toBe(0);
    const english = constructions;
    switchWindow('zh-CN');
    expect(constructions - english).toBeLessThanOrEqual(4);
    const warmed = constructions;
    const first = root.root.findAllByType('li')[0];
    expect(JSON.stringify(root.toJSON())).toContain('2023年');
    switchWindow('en');
    switchWindow('zh-CN');
    expect(root.root.findAllByType('li')[0]).toBe(first);
    rowRenders = 0;
    act(() => input.props.onChange({ target: { value: 'Planning' } }));
    expect(rowRenders).toBe(0);
    expect(constructions).toBe(warmed);
    switchWindow('en');
  } finally {
    Intl.DateTimeFormat = DateTimeFormat;
    Date.prototype.toLocaleDateString = toLocaleDateString;
    Date.prototype.toLocaleTimeString = toLocaleTimeString;
  }
});

test('shift-selection on reused rows follows the filtered order, and a row still opens after deselection', () => {
  for (const title of ['Plan A', 'Other', 'Plan B', 'Plan C']) meetings.push({ id: title, title });
  mount();
  const select = (name: string, shiftKey = false) => act(() => {
    root.root.findByProps({ 'aria-label': `Select ${name}` }).props.onClick({ stopPropagation() {}, shiftKey });
  });
  const filter = (value: string) => act(() => {
    root.root.findByProps({ 'aria-label': 'Filter meetings' }).props.onChange({ target: { value } });
  });
  select('Plan A');
  filter('plan');
  select('Plan C', true);
  filter('');
  expect(root.root.findAllByType(Checkbox).filter(node => node.props.checked === true)
    .map(node => node.props['aria-label'])).toEqual(['Deselect Plan A', 'Deselect Plan B', 'Deselect Plan C']);
  act(() => root.root.findByProps({ 'aria-label': 'Clear selection' }).props.onClick());
  act(() => root.root.findAllByType('li')[2].props.onClick({}));
  expect(router.push).toHaveBeenCalledWith('/meeting-details?id=Plan%20B');
});
