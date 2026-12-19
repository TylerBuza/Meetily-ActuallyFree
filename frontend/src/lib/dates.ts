/** Date wording shared by lists, headers, and search. */

const DAY_MS = 86_400_000;

// JavaScriptCore can retain a Date's local fields after a system zone
// change. Read them from a fresh copy of the instant, including for labels
// such as "Yesterday" that must agree with the formatted clock time.
function localDate(date: Date): Date {
  return new Date(date.getTime());
}

// One lazy formatter per fixed shape. A list may contain thousands of distinct
// dates; only the formatters need to survive a render.
function localFormat(options: Intl.DateTimeFormatOptions) {
  let formatter: Intl.DateTimeFormat | undefined;
  return (date: Date): string => {
    // Date.toLocale* returns "Invalid Date" here, whereas Intl.format throws.
    const local = localDate(date);
    const instant = local.getTime();
    if (Number.isNaN(instant)) return date.toString();
    // A default-zone formatter remembers the zone at construction. Format
    // local clock fields in a fixed zone so independently warmed shapes
    // agree after a system zone change. Use this instant's offset for DST.
    const localTime = instant - local.getTimezoneOffset() * 60_000;
    // The offset can push a valid date beyond Date's ±100 million day range.
    if (Math.abs(localTime) > 100_000_000 * DAY_MS) return date.toLocaleString(undefined, options);
    formatter ??= new Intl.DateTimeFormat(undefined, { ...options, timeZone: 'UTC' });
    return formatter.format(localTime);
  };
}

const month = localFormat({ month: 'long' });
const monthYear = localFormat({ month: 'long', year: 'numeric' });
const weekday = localFormat({ weekday: 'long' });
const monthDayYear = localFormat({ month: 'short', day: 'numeric', year: 'numeric' });
const weekdayDate = localFormat({ weekday: 'short', month: 'short', day: 'numeric' });
const weekdayDateYear = localFormat({ weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
export const formatMonthDay = localFormat({ month: 'short', day: 'numeric' });
export const formatTime = localFormat({ hour: 'numeric', minute: '2-digit' });

export function formatWeekdayDate(date: Date, includeYear = false): string {
  return includeYear ? weekdayDateYear(date) : weekdayDate(date);
}

function startOfDay(date: Date): number {
  return localDate(date).setHours(0, 0, 0, 0);
}

export function parseDate(value?: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Section a date falls in, relative to now: Today, Yesterday, Previous 7 days, … */
export function dateSection(date: Date, now: Date = new Date()): string {
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (days <= 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return 'Previous 7 days';
  const then = localDate(date);
  const today = localDate(now);
  if (then.getFullYear() !== today.getFullYear()) return monthYear(date);
  return then.getMonth() === today.getMonth() ? 'Earlier this month' : month(date);
}

export function formatShortDate(date: Date, now: Date = new Date()): string {
  return localDate(date).getFullYear() === localDate(now).getFullYear() ? formatMonthDay(date) : monthDayYear(date);
}

/** "Today, 2:30 PM", "Yesterday, 9:00 AM", "Sep 12, 4:15 PM". */
export function formatWhen(date: Date, now: Date = new Date()): string {
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  const time = formatTime(date);
  if (days === 0) return `Today, ${time}`;
  if (days === 1) return `Yesterday, ${time}`;
  if (days > 1 && days < 7) return `${weekday(date)}, ${time}`;
  return `${formatShortDate(date, now)}, ${time}`;
}

/** "in 2 days", "tomorrow", "in 3 hours", "in 12 min", "now". */
export function formatRelativeFuture(target: Date, now: Date = new Date()): string {
  const diff = target.getTime() - now.getTime();
  if (diff <= 5 * 60_000) return diff > -60 * 60_000 ? 'now' : 'earlier';
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return `in ${minutes} min`;
  const days = Math.round((startOfDay(target) - startOfDay(now)) / DAY_MS);
  if (days === 0) {
    const hours = Math.round(minutes / 60);
    return `in ${hours} hour${hours === 1 ? '' : 's'}`;
  }
  if (days === 1) return 'tomorrow';
  return `in ${days} days`;
}

/** "Last seen 3 days ago" style: "today", "yesterday", "3 days ago", "Sep 12". */
export function formatRelativePast(date: Date, now: Date = new Date()): string {
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  if (days < 28) {
    const weeks = Math.round(days / 7);
    return `${weeks} week${weeks === 1 ? '' : 's'} ago`;
  }
  return formatShortDate(date, now);
}

/** "45m", "1h 05m", "38s". */
export function formatDuration(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m`;
  return `${total}s`;
}

/** Recording timer: "4:05", "12:34", "1:02:03". */
export function formatClock(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  const mm = String(m).padStart(h > 0 ? 2 : 1, '0');
  return h > 0 ? `${h}:${mm}:${String(s).padStart(2, '0')}` : `${mm}:${String(s).padStart(2, '0')}`;
}
