// Run with: node --test tests/lib/meeting-titles.test.ts
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { setCurrentLocale } from '../../src/i18n/translate.ts';
import { dateSection, formatMonthDay, formatShortDate, formatTime, formatWeekdayDate, formatWhen } from '../../src/lib/dates.ts';
import {
  DEFAULT_PREFIX,
  defaultMeetingTitle,
  displayTitle,
  finalizeDefaultTitle,
  groupMeetingTitle,
  isDefaultTitle,
  timeRange,
} from '../../src/lib/meeting-titles.ts';

const start = new Date(2026, 8, 28, 14, 30);

test('cached dates and automatic titles use the local day and time after zone changes, including DST', () => {
  const original = process.env.TZ;
  const systemZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const early = new Date('2026-01-01T02:30:00Z');
  const time = (date: Date) => date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const day = (date: Date) => date.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  try {
    process.env.TZ = 'UTC';
    // A library row can warm the time formatter before a title needs a weekday.
    assert.equal(formatTime(early), time(early));
    const zhTime = (date: Date) => date.toLocaleTimeString('zh-CN', { hour: 'numeric', minute: '2-digit' });
    assert.equal(formatTime(early, 'zh-CN'), zhTime(early));
    // The same Date object can have been used for relative labels before the switch.
    const later = new Date('2026-01-01T09:30:00Z');
    assert.equal(early.getTimezoneOffset(), 0);
    assert.equal(dateSection(early, later), 'Today');
    for (const zone of ['America/Los_Angeles', 'Asia/Kathmandu', 'UTC']) {
      process.env.TZ = zone;
      const local = new Date(early.getTime());
      const expected = `${DEFAULT_PREFIX}${day(local)} · ${time(local).replace(/\u202f/g, ' ')}`;
      setCurrentLocale('zh-CN');
      assert.equal(defaultMeetingTitle(early), expected);
      assert.equal(defaultMeetingTitle(local), expected);
      assert.equal(displayTitle('New Meeting', local.toISOString()), expected);
      const end = new Date(early.getTime() + 15 * 60_000);
      const from = time(local).replace(/\u202f/g, ' ').replace(/\s?(AM|PM)$/i, '');
      const to = time(end).replace(/\u202f/g, ' ');
      assert.equal(finalizeDefaultTitle(expected, early, end), `${DEFAULT_PREFIX}${day(local)} · ${from}–${to}`);
      const short = local.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      assert.equal(formatMonthDay(local), short);
      assert.equal(groupMeetingTitle('Plan', local, [`Plan — ${short}`]), `Plan — ${short}, ${time(local).replace(/\u202f/g, ' ')}`);
      const now = new Date('2026-02-15T12:00:00Z');
      const year = local.getFullYear() === now.getFullYear() ? undefined : 'numeric';
      assert.equal(formatShortDate(local, now), local.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year }));
      assert.equal(dateSection(local, now), local.toLocaleDateString(undefined, { month: 'long', year }));
      assert.equal(formatWhen(local, local), `Today, ${time(local)}`);
      const relative = zone === 'America/Los_Angeles' ? 'Yesterday' : 'Today';
      assert.equal(formatWhen(early, later), `${relative}, ${time(local)}`);
      assert.equal(dateSection(early, later), relative);
      const zhRelative = zone === 'America/Los_Angeles' ? '昨天' : '今天';
      assert.equal(formatWhen(early, later, 'zh-CN'), `${zhRelative} ${zhTime(local)}`);
      assert.equal(dateSection(early, later, 'zh-CN'), zhRelative);
      assert.equal(formatShortDate(early, now, 'zh-CN'), local.toLocaleDateString('zh-CN', { month: 'short', day: 'numeric', year }));
      assert.equal(dateSection(early, now, 'zh-CN'), local.toLocaleDateString('zh-CN', { month: 'long', year }));
      assert.equal(formatShortDate(early, now), formatShortDate(local, now));
      assert.equal(dateSection(early, now), dateSection(local, now));
      if (zone === 'America/Los_Angeles') {
        // Successive local midnights can be 23 or 25 hours apart.
        for (const [month, day] of [[2, 8], [10, 1]]) {
          const date = new Date(2026, month, day, 12);
          const tomorrow = new Date(2026, month, day + 1, 12);
          assert.equal(dateSection(date, tomorrow), 'Yesterday');
          assert.equal(formatWhen(date, tomorrow), `Yesterday, ${time(date)}`);
          assert.equal(formatWhen(date, tomorrow, 'zh-CN'), `昨天 ${zhTime(date)}`);
        }
      }
      const limit = new Date((zone === 'America/Los_Angeles' ? -1 : 1) * 8_640_000_000_000_000);
      assert.equal(formatTime(limit), time(limit));
      assert.equal(formatWeekdayDate(limit), day(limit));
      for (const stamp of ['2026-03-08T09:59:00Z', '2026-03-08T10:01:00Z', '2026-11-01T08:59:00Z', '2026-11-01T09:01:00Z']) {
        const date = new Date(stamp);
        assert.equal(formatTime(date), time(date));
        assert.equal(formatTime(date, 'zh-CN'), zhTime(date));
        assert.equal(formatWeekdayDate(date), day(date));
        assert.equal(defaultMeetingTitle(date), `${DEFAULT_PREFIX}${day(date)} · ${time(date).replace(/\u202f/g, ' ')}`);
      }
      assert.equal(defaultMeetingTitle(new Date(NaN)), `${DEFAULT_PREFIX}Invalid Date · Invalid Date`);
      setCurrentLocale('en');
      assert.equal(defaultMeetingTitle(early), expected);
    }
  } finally {
    setCurrentLocale('en');
    // Bun keeps the last applied zone when TZ is deleted.
    process.env.TZ = original ?? systemZone;
    if (original === undefined) {
      new Date().getTimezoneOffset();
      delete process.env.TZ;
    }
  }
});

test('default titles carry the day and start time', () => {
  const title = defaultMeetingTitle(start);
  assert.ok(title.startsWith(DEFAULT_PREFIX));
  assert.match(title, /Sep 28/);
  assert.match(title, /2:30/);
  assert.ok(isDefaultTitle(title));
});

test('finishing a recording adds the end of the slot, once', () => {
  const end = new Date(2026, 8, 28, 15, 15);
  const finished = finalizeDefaultTitle(defaultMeetingTitle(start), start, end);
  assert.match(finished, /2:30.3:15/);
  assert.ok(finished.startsWith(DEFAULT_PREFIX));
  // A title the user changed is left alone.
  assert.equal(finalizeDefaultTitle('Budget review', start, end), 'Budget review');
});

test('group titles use the group name and date, adding time on a clash', () => {
  const first = groupMeetingTitle('Weekly Standup', start);
  assert.match(first, /^Weekly Standup — Sep 28$/);
  assert.match(groupMeetingTitle('Weekly Standup', start, [first]), /^Weekly Standup — Sep 28, 2:30/);
  assert.equal(isDefaultTitle(first), false);
});

test('legacy auto titles display in the new format', () => {
  assert.ok(isDefaultTitle('Meeting 27_09_26_23_05_13'));
  assert.ok(displayTitle('Meeting 27_09_26_23_05_13', start.toISOString()).startsWith(DEFAULT_PREFIX));
  assert.equal(displayTitle('Q4 planning', start.toISOString()), 'Q4 planning');
  assert.equal(displayTitle('', null), 'Untitled meeting');
});

describe('timeRange', () => {
  test('a range inside one minute is just that time', () => {
    const start = new Date(2026, 8, 28, 13, 50, 5);
    assert.equal(timeRange(start, new Date(2026, 8, 28, 13, 50, 40)), timeRange(start, start));
    assert.doesNotMatch(timeRange(start, new Date(2026, 8, 28, 13, 50, 40)), /–/);
  });
});
