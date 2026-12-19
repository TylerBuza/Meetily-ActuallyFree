/** Date wording shared by lists, headers, and search. */
import { DEFAULT_LOCALE, type Locale } from '../i18n/locales.ts';
import { translate } from '../i18n/translate.ts';

const DAY_MS = 86_400_000;

// JavaScriptCore can retain a Date's local fields after a system zone
// change. Read them from a fresh copy of the instant, including for labels
// such as "Yesterday" that must agree with the formatted clock time.
function localDate(date: Date): Date {
  return new Date(date.getTime());
}

// At most two formatters per fixed shape. Titles, prompts and export metadata
// omit the display locale, preserving the system clock and calendar. Cache
// neither the input date nor its offset: a reused instant can cross a zone.
function localFormat(options: Intl.DateTimeFormatOptions) {
  const formats: Partial<Record<Locale, Intl.DateTimeFormat>> = {};
  return (date: Date, locale: Locale = DEFAULT_LOCALE): string => {
    // Date.toLocale* returns "Invalid Date" here, whereas Intl.format throws.
    const local = localDate(date);
    const instant = local.getTime();
    if (Number.isNaN(instant)) return date.toString();
    // A default-zone formatter remembers the zone at construction. Format
    // local clock fields in a fixed zone so independently warmed shapes
    // agree after a system zone change. Use this instant's offset for DST.
    const localTime = instant - local.getTimezoneOffset() * 60_000;
    // The offset can push a valid date beyond Date's ±100 million day range.
    const key = locale === 'zh-CN' ? locale : DEFAULT_LOCALE;
    const language = key === DEFAULT_LOCALE ? undefined : key;
    if (Math.abs(localTime) > 100_000_000 * DAY_MS) return local.toLocaleString(language, options);
    const formatter = formats[key] ??= new Intl.DateTimeFormat(language, { ...options, timeZone: 'UTC' });
    return formatter.format(localTime);
  };
}

const month = localFormat({ month: 'long' });
const monthYear = localFormat({ month: 'long', year: 'numeric' });
const weekday = localFormat({ weekday: 'long' });
export const formatLongDate = localFormat({ weekday: 'long', month: 'long', day: 'numeric' });
export const formatWeekdayShort = localFormat({ weekday: 'short' });
const monthDayYear = localFormat({ month: 'short', day: 'numeric', year: 'numeric' });
const weekdayDate = localFormat({ weekday: 'short', month: 'short', day: 'numeric' });
const weekdayDateYear = localFormat({ weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
export const formatMonthDay = localFormat({ month: 'short', day: 'numeric' });
export const formatTime = localFormat({ hour: 'numeric', minute: '2-digit' });

export function formatWeekdayDate(date: Date, includeYear = false, locale: Locale = DEFAULT_LOCALE): string {
  return includeYear ? weekdayDateYear(date, locale) : weekdayDate(date, locale);
}

function startOfDay(date: Date): number {
  return localDate(date).setHours(0, 0, 0, 0);
}

export function parseDate(value?: string | null): Date | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function relativeDateSection(date: Date, now: Date) {
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (days <= 0) return 'dates.today';
  if (days === 1) return 'dates.yesterday';
  if (days < 7) return 'dates.previous7Days';
  const then = localDate(date);
  const today = localDate(now);
  if (then.getFullYear() === today.getFullYear() && then.getMonth() === today.getMonth()) return 'dates.earlierThisMonth';
  return null;
}

/** Keep list rows (and any inline editors) mounted when their heading changes language. */
export function dateSectionKey(date: Date, now: Date): string {
  const key = relativeDateSection(date, now);
  if (key) return key;
  const then = localDate(date);
  return `month:${then.getFullYear()}:${then.getMonth()}`;
}

/** Section a date falls in, relative to now: Today, Yesterday, Previous 7 days, … */
export function dateSection(date: Date, now: Date = new Date(), locale: Locale = DEFAULT_LOCALE): string {
  const key = relativeDateSection(date, now);
  if (key) return translate(locale, key);
  return localDate(date).getFullYear() === localDate(now).getFullYear() ? month(date, locale) : monthYear(date, locale);
}

/** True when the date belongs to the Today or Yesterday section. Callers use this
 *  instead of comparing `dateSection()` output, which is language-dependent. */
export function isRecentDateSection(date: Date, now: Date = new Date()): boolean {
  return Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS) <= 1;
}

/** Large clock time on the recording-ready screen. */
export function formatClockTime(date: Date, locale: Locale): string {
  return formatTime(date, locale).replace(/\u202f/g, ' ');
}

export function formatShortDate(date: Date, now: Date = new Date(), locale: Locale = DEFAULT_LOCALE): string {
  return localDate(date).getFullYear() === localDate(now).getFullYear() ? formatMonthDay(date, locale) : monthDayYear(date, locale);
}

/** "Today, 2:30 PM", "Yesterday, 9:00 AM", "Sep 12, 4:15 PM". */
export function formatWhen(date: Date, now: Date = new Date(), locale: Locale = DEFAULT_LOCALE): string {
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  const time = formatTime(date, locale);
  if (days === 0) return translate(locale, 'dates.todayWithTime', { time });
  if (days === 1) return translate(locale, 'dates.yesterdayWithTime', { time });
  const day = days > 1 && days < 7
    ? weekday(date, locale)
    : formatShortDate(date, now, locale);
  return translate(locale, 'dates.dateWithTime', { day, time });
}

/** "in 2 days", "tomorrow", "in 3 hours", "in 12 min", "now". */
export function formatRelativeFuture(target: Date, now: Date = new Date(), locale: Locale = DEFAULT_LOCALE): string {
  const diff = target.getTime() - now.getTime();
  if (diff <= 5 * 60_000) return translate(locale, diff > -60 * 60_000 ? 'dates.now' : 'dates.earlier');
  const minutes = Math.round(diff / 60_000);
  if (minutes < 60) return translate(locale, 'dates.inMinutes', { minutes });
  const days = Math.round((startOfDay(target) - startOfDay(now)) / DAY_MS);
  if (days === 0) {
    const hours = Math.round(minutes / 60);
    return translate(locale, hours === 1 ? 'dates.inHoursOne' : 'dates.inHoursOther', { hours });
  }
  if (days === 1) return translate(locale, 'dates.tomorrow');
  return translate(locale, 'dates.inDaysOther', { days });
}

/** "Last seen 3 days ago" style: "today", "yesterday", "3 days ago", "Sep 12". */
export function formatRelativePast(date: Date, now: Date = new Date(), locale: Locale = DEFAULT_LOCALE): string {
  const days = Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
  if (days <= 0) return translate(locale, 'dates.pastToday');
  if (days === 1) return translate(locale, 'dates.pastYesterday');
  if (days < 7) return translate(locale, 'dates.daysAgoOther', { days });
  if (days < 28) {
    const weeks = Math.round(days / 7);
    return translate(locale, weeks === 1 ? 'dates.weeksAgoOne' : 'dates.weeksAgoOther', { weeks });
  }
  return formatShortDate(date, now, locale);
}

/** "45m", "1h 05m", "38s". */
export function formatDuration(seconds?: number | null, locale: Locale = DEFAULT_LOCALE): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return translate(locale, 'dates.durationHoursMinutes', { hours: h, minutes: String(m).padStart(2, '0') });
  if (m > 0) return translate(locale, 'dates.durationMinutes', { minutes: m });
  return translate(locale, 'dates.durationSeconds', { seconds: total });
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
