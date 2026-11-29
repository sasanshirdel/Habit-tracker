import { addDays } from '@habit/habit-engine';
import { getIntlCalendar, getIntlLocale, type CalendarSystem } from '@habit/localization';
import type { HabitColorToken } from '@habit/shared-validation';
import type { Locale } from '@/lib/i18n/config';

/**
 * Pure display helpers of the weekly matrix (backlog P3-07, ADR-0035): local dates in the user's
 * calendar (Solar Hijri or Gregorian) with the page locale's digits, durations as `h:mm`, and
 * number input that accepts Persian and Arabic-Indic digits.
 *
 * Local dates are ISO `YYYY-MM-DD` strings (ADR-0028). They are formatted at noon UTC with
 * `timeZone: 'UTC'`, so the calendar day never shifts with the browser's zone.
 */

const instantOf = (date: string): Date => new Date(`${date}T12:00:00Z`);

function dateFormatter(
  locale: Locale,
  calendar: CalendarSystem,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(getIntlLocale(locale), {
    ...options,
    calendar: getIntlCalendar(calendar),
    timeZone: 'UTC',
  });
}

/** The seven local dates of a week starting on `from`. */
export function weekDates(from: string): string[] {
  return Array.from({ length: 7 }, (_, i) => addDays(from, i));
}

/**
 * Column header parts: weekday and day of month ("Mon", "23" / "دوشنبه", "۲"). `narrow` gives one
 * letter (Persian short weekdays are full words, too wide for a phone's week strip).
 */
export function dayHeader(
  date: string,
  locale: Locale,
  calendar: CalendarSystem,
  weekday: 'short' | 'narrow' = 'short',
) {
  const at = instantOf(date);
  return {
    weekday: dateFormatter(locale, calendar, { weekday }).format(at),
    day: dateFormatter(locale, calendar, { day: 'numeric' }).format(at),
  };
}

/** A full date for labels: "Monday, 23 November 2026" / "دوشنبه ۳ آذر ۱۴۰۵". */
export function longDate(date: string, locale: Locale, calendar: CalendarSystem): string {
  const formatter = dateFormatter(locale, calendar, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  if (locale !== 'fa') return formatter.format(instantOf(date));
  // ICU's Persian full-date pattern is "y MMMM d, EEEE" ("۱۴۰۵ آذر ۷, شنبه", with a Latin comma);
  // Persian prose reads weekday, day, month, year.
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    formatter.formatToParts(instantOf(date)).find((p) => p.type === type)?.value ?? '';
  return `${part('weekday')} ${part('day')} ${part('month')} ${part('year')}`;
}

/** The week's range as a title: "23 – 29 Nov 2026" / "۲ تا ۸ آذر ۱۴۰۵". */
export function weekRangeLabel(
  from: string,
  to: string,
  locale: Locale,
  calendar: CalendarSystem,
): string {
  return dateFormatter(locale, calendar, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).formatRange(instantOf(from), instantOf(to));
}

const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

/** Latin digits for Persian/Arabic-Indic ones; `٫` and `,` (decimal separators) become `.`. */
export function normalizeDigits(input: string): string {
  let out = '';
  for (const char of input.trim()) {
    const persian = PERSIAN_DIGITS.indexOf(char);
    const arabic = ARABIC_DIGITS.indexOf(char);
    if (persian >= 0) out += String(persian);
    else if (arabic >= 0) out += String(arabic);
    else if (char === '٫' || char === ',') out += '.';
    else out += char;
  }
  return out;
}

/** A typed amount, or `null` when it is not a finite number ≥ 0. */
export function parseAmount(input: string): number | null {
  const text = normalizeDigits(input);
  if (!/^\d+(\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  return Number.isFinite(value) ? value : null;
}

/**
 * A typed duration in seconds: `h:mm` (`1:30`), or whole minutes (`45`). `null` when malformed or
 * the minutes of `h:mm` are 60 or more.
 */
export function parseDuration(input: string): number | null {
  const text = normalizeDigits(input).replace('：', ':');
  const hm = /^(\d{1,2}):(\d{1,2})$/.exec(text);
  if (hm) {
    const minutes = Number(hm[2]);
    if (minutes >= 60) return null;
    return Number(hm[1]) * 3600 + minutes * 60;
  }
  if (/^\d{1,4}$/.test(text)) return Number(text) * 60;
  return null;
}

/** Seconds as `h:mm` in the locale's digits (`1:05` / `۱:۰۵`), rounded down to the minute. */
export function formatDuration(seconds: number, locale: Locale): string {
  const total = Math.max(0, Math.floor(seconds / 60));
  const intl = getIntlLocale(locale);
  const h = new Intl.NumberFormat(intl).format(Math.floor(total / 60));
  const m = new Intl.NumberFormat(intl, { minimumIntegerDigits: 2 }).format(total % 60);
  return `${h}:${m}`;
}

/** Seconds as `h:mm` with Latin digits, for an input's initial text. */
export function durationInputText(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds / 60));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * Tailwind classes of each palette colour (literal strings, so Tailwind generates them; the
 * values are the `habit-*` design tokens of `@habit/ui`, never raw colours).
 */
export const habitColorClasses: Record<HabitColorToken, { bg: string; border: string }> = {
  slate: { bg: 'bg-habit-slate', border: 'border-habit-slate' },
  red: { bg: 'bg-habit-red', border: 'border-habit-red' },
  orange: { bg: 'bg-habit-orange', border: 'border-habit-orange' },
  amber: { bg: 'bg-habit-amber', border: 'border-habit-amber' },
  yellow: { bg: 'bg-habit-yellow', border: 'border-habit-yellow' },
  lime: { bg: 'bg-habit-lime', border: 'border-habit-lime' },
  green: { bg: 'bg-habit-green', border: 'border-habit-green' },
  teal: { bg: 'bg-habit-teal', border: 'border-habit-teal' },
  cyan: { bg: 'bg-habit-cyan', border: 'border-habit-cyan' },
  sky: { bg: 'bg-habit-sky', border: 'border-habit-sky' },
  blue: { bg: 'bg-habit-blue', border: 'border-habit-blue' },
  indigo: { bg: 'bg-habit-indigo', border: 'border-habit-indigo' },
  violet: { bg: 'bg-habit-violet', border: 'border-habit-violet' },
  purple: { bg: 'bg-habit-purple', border: 'border-habit-purple' },
  pink: { bg: 'bg-habit-pink', border: 'border-habit-pink' },
  rose: { bg: 'bg-habit-rose', border: 'border-habit-rose' },
};

export function colorClassesOf(color: string | null): { bg: string; border: string } {
  return habitColorClasses[(color ?? 'slate') as HabitColorToken] ?? habitColorClasses.slate;
}
