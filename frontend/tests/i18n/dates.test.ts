/**
 * Date wording follows the interface language. English keeps its previous
 * output; the Chinese locale switches relative wording, units and calendar
 * formatting explicitly instead of relying on the OS locale.
 */
import { afterEach, expect, test } from 'bun:test'
import { setCurrentLocale, translate } from '../../src/i18n/translate'
import { describeSchedule, displayTime, nextOccurrence, type GroupSchedule } from '../../src/lib/schedule'
import { defaultMeetingTitle, displayTitle, finalizeDefaultTitle, groupMeetingTitle } from '../../src/lib/meeting-titles'
import {
  dateSection,
  dateSectionKey,
  formatClockTime,
  formatClock,
  formatDuration,
  formatLongDate,
  formatMonthDay,
  formatRelativeFuture,
  formatRelativePast,
  formatShortDate,
  formatWeekdayShort,
  formatWhen,
  isRecentDateSection,
} from '../../src/lib/dates'

const now = new Date(2026, 8, 28, 12, 0, 0)
const at = (days: number, hours = 12) => new Date(2026, 8, 28 + days, hours, 0, 0)

afterEach(() => setCurrentLocale('en'))

test('English keeps the previous wording and units', () => {
  expect(dateSection(now, now)).toBe('Today')
  expect(dateSection(at(-1), now)).toBe('Yesterday')
  expect(dateSection(at(-3), now)).toBe('Previous 7 days')
  expect(formatRelativePast(now, now)).toBe('today')
  expect(formatRelativePast(at(-1), now)).toBe('yesterday')
  expect(formatRelativePast(at(-7), now)).toBe('1 week ago')
  expect(formatRelativeFuture(at(0, 13), now)).toBe('in 1 hour')
  expect(formatRelativeFuture(new Date(now.getTime() + 2 * 3600_000), now)).toBe('in 2 hours')
  expect(formatRelativeFuture(at(1), now)).toBe('tomorrow')
  expect(formatRelativePast(at(-3), now)).toBe('3 days ago')
  expect(formatDuration(45)).toBe('45s')
  expect(formatDuration(65)).toBe('1m')
  expect(formatDuration(38)).toBe('38s')
  expect(formatDuration(3900)).toBe('1h 05m')
  expect(formatWhen(now, now)).toMatch(/^Today, /)
})

test('Simplified Chinese switches relative wording, units and formatting', () => {
  const zh = 'zh-CN'
  expect(dateSection(now, now, zh)).toBe('今天')
  expect(dateSection(at(-1), now, zh)).toBe('昨天')
  expect(dateSection(at(-3), now, zh)).toBe('过去 7 天')
  expect(dateSection(at(-10), now, zh)).toBe('本月早些时候')
  expect(formatRelativeFuture(at(0, 14), now, zh)).toBe('2 小时后')
  expect(formatRelativeFuture(new Date(now.getTime() + 20 * 60_000), now, zh)).toBe('20 分钟后')
  expect(formatRelativeFuture(at(1), now, zh)).toBe('明天')
  expect(formatRelativeFuture(at(3), now, zh)).toBe('3 天后')
  expect(formatRelativePast(at(-1), now, zh)).toBe('昨天')
  expect(formatRelativePast(at(-3), now, zh)).toBe('3 天前')
  expect(formatRelativePast(at(-14), now, zh)).toBe('2 周前')
  expect(formatDuration(45, zh)).toBe('45秒')
  expect(formatDuration(65, zh)).toBe('1分钟')
  expect(formatDuration(3900, zh)).toBe('1小时05分')
  expect(formatDuration(null, zh)).toBe('')
  expect(formatWhen(now, now, zh)).toBe('今天 12:00')
  expect(formatWhen(at(-1), now, zh)).toBe('昨天 12:00')
  expect(formatWhen(at(-3), now, zh)).toBe('星期五 12:00')
  expect(formatWhen(at(-7), now, zh)).toBe('9月21日 12:00')
  expect(formatShortDate(now, now, zh)).toBe('9月28日')
  expect(formatLongDate(now, zh)).toBe('9月28日星期一')
  expect(formatClockTime(now, zh)).toBe('12:00')
  expect(formatWeekdayShort(now, zh)).toBe('周一')
})

test('switching UI languages leaves prompts, export metadata, timestamps and titles alone', () => {
  const end = at(0, 13)
  const base = defaultMeetingTitle(now)
  const originals = () => [
    defaultMeetingTitle(now), finalizeDefaultTitle(base, now, end),
    groupMeetingTitle('周会 {name}', now), displayTitle('Budget 预算', now.toISOString()),
    formatShortDate(now, now), formatWhen(now, now), formatDuration(3900), formatClock(3900),
  ]
  const before = originals()
  expect(base.startsWith('Meeting · ')).toBe(true)
  setCurrentLocale('zh-CN')
  expect(dateSection(now, now, 'zh-CN')).toBe('今天')
  expect(displayTitle('', undefined, translate('zh-CN', 'common.untitledMeeting'))).toBe('未命名会议')
  expect(displayTitle('Untitled meeting', undefined, '未命名会议')).toBe('Untitled meeting')
  expect(displayTitle('')).toBe('Untitled meeting')
  expect(originals()).toEqual(before)
  expect(isRecentDateSection(at(-1), now)).toBe(true)
  expect(isRecentDateSection(at(-2), now)).toBe(false)
  setCurrentLocale('en')
  expect(dateSection(now, now)).toBe('Today')
  expect(originals()).toEqual(before)
})

test('date group keys distinguish months and years independently of the rendered headings', () => {
  const previous = new Date(2025, 8, 28)
  const days = [now, at(-1), at(-3), at(-9), at(-32), previous, new Date(2024, 8, 28)]
  const keys = days.map(date => dateSectionKey(date, now))
  expect(new Set(keys).size).toBe(days.length)
  setCurrentLocale('zh-CN')
  expect(days.map(date => dateSectionKey(date, now))).toEqual(keys)
  expect(dateSectionKey(at(-4), now)).toBe(keys[2])
  expect(dateSectionKey(new Date(2025, 8, 1), now)).toBe(keys[5])
  expect(dateSection(previous, now, 'zh-CN')).toBe('2025年9月')
  expect(formatMonthDay(previous, 'zh-CN')).toBe('9月28日')
  expect(formatMonthDay(previous, 'en')).toBe(previous.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }))
})

test('all dynamic weekday keys resolve without changing the clock, weekdays or biweekly anchor', () => {
  const time = displayTime(570)
  const days = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
  for (const [day, name] of days.entries()) {
    const schedule: GroupSchedule = { weekdays: [day], time: '09:30', cadence: 'weekly' }
    expect(describeSchedule(schedule, translate.bind(null, 'en'))).toBe(describeSchedule(schedule))
    expect(describeSchedule(schedule, translate.bind(null, 'zh-CN'))).toBe(`每${name} ${time}`)
  }
  const schedule: GroupSchedule = { weekdays: [1, 3], time: '09:30', cadence: 'biweekly', anchorDate: '2026-09-21' }
  const before = JSON.stringify(schedule)
  const next = nextOccurrence(schedule, now)
  const zh = translate.bind(null, 'zh-CN')
  expect(describeSchedule(schedule, zh)).toBe(`每两周的周一、周三 ${time}`)
  expect(describeSchedule({ ...schedule, weekdays: [0, 1, 2, 3, 4, 5, 6] }, zh)).toContain(days.join('、'))
  expect(describeSchedule({ ...schedule, weekdays: [1, 2, 3, 4, 5], cadence: 'weekly' }, zh)).toBe(`每个工作日 ${time}`)
  expect(JSON.stringify(schedule)).toBe(before)
  expect(nextOccurrence(schedule, now)).toEqual(next)
})
