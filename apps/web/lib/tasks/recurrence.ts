import {
  dayToGregorian,
  dayToSolarHijri,
  gregorianToDay,
  isoWeekday,
  listRecurrences,
  parseLocalDate,
  solarHijriToDay,
} from '@habit/habit-engine';
import { getIntlCalendar, getIntlLocale, type CalendarSystem } from '@habit/localization';
import type { RecurrenceRule } from '@habit/shared-types';
import { recurrenceRuleSchema, type RecurrenceRuleValue } from '@habit/shared-validation';
import type { Locale } from '@/lib/i18n/config';

/**
 * The repeat editor of the task dialog (backlog P4-05, ADR-0044): presets built from the task's
 * anchor date (due date, else start date), the readable summary and the next dates — computed
 * with the same engine the API uses (`@habit/habit-engine`), so the preview never disagrees.
 */
export const REPEAT_PRESETS = [
  'none',
  'daily',
  'weekdays',
  'weekly',
  'monthly_day',
  'monthly_weekday',
  'yearly',
  'custom',
] as const;
export type RepeatPreset = (typeof REPEAT_PRESETS)[number];

/** Week start of weekly rules: Saturday with Solar Hijri months (Iran), Monday otherwise. */
export function weekStartFor(calendar: CalendarSystem): RecurrenceRule['weekStart'] {
  return calendar === 'solar_hijri' ? 'saturday' : 'monday';
}

const BASE = {
  interval: 1,
  weekdays: null,
  monthDays: null,
  ordinalWeekdays: null,
  month: null,
  count: null,
  until: null,
} as const;

/** Year, month and day of a local date in the calendar of the user's months. */
export function calendarParts(date: string, calendar: CalendarSystem) {
  const day = parseLocalDate(date);
  return calendar === 'solar_hijri' ? dayToSolarHijri(day) : dayToGregorian(day);
}

/** Which week of its month a date falls in (1..4), or -1 when it is in the month's last week. */
export function ordinalOf(date: string, calendar: CalendarSystem): number {
  const { day } = calendarParts(date, calendar);
  const n = Math.ceil(day / 7);
  return n >= 5 ? -1 : n;
}

/** The rule a preset stands for, anchored on `anchor`; `null` for none (custom keeps `current`). */
export function presetRule(
  preset: RepeatPreset,
  anchor: string,
  calendar: CalendarSystem,
  current: RecurrenceRule | null = null,
): RecurrenceRule | null {
  const weekStart = weekStartFor(calendar);
  const parts = calendarParts(anchor, calendar);
  const weekday = isoWeekday(anchor);
  switch (preset) {
    case 'none':
      return null;
    case 'daily':
      return { ...BASE, frequency: 'daily', weekStart, calendar };
    case 'weekdays':
      return {
        ...BASE,
        frequency: 'weekly',
        weekdays: calendar === 'solar_hijri' ? [1, 2, 3, 6, 7] : [1, 2, 3, 4, 5],
        weekStart,
        calendar,
      };
    case 'weekly':
      return { ...BASE, frequency: 'weekly', weekdays: [weekday], weekStart, calendar };
    case 'monthly_day':
      return { ...BASE, frequency: 'monthly', monthDays: [parts.day], weekStart, calendar };
    case 'monthly_weekday':
      return {
        ...BASE,
        frequency: 'monthly',
        ordinalWeekdays: [{ weekday, ordinal: ordinalOf(anchor, calendar) }],
        weekStart,
        calendar,
      };
    case 'yearly':
      return {
        ...BASE,
        frequency: 'yearly',
        month: parts.month,
        monthDays: [parts.day],
        weekStart,
        calendar,
      };
    case 'custom':
      return current ?? { ...BASE, frequency: 'weekly', weekdays: [weekday], weekStart, calendar };
  }
}

/** Same rule, field by field (the schema's normal form). */
export function sameRule(a: RecurrenceRule | null, b: RecurrenceRule | null): boolean {
  if (a === null || b === null) return a === b;
  const norm = (r: RecurrenceRule) => {
    const parsed = recurrenceRuleSchema.safeParse(r);
    return JSON.stringify(parsed.success ? parsed.data : r);
  };
  return norm(a) === norm(b);
}

/** The preset a rule matches for this anchor, else `custom`. */
export function presetOf(
  rule: RecurrenceRule | null,
  anchor: string,
  calendar: CalendarSystem,
): RepeatPreset {
  if (rule === null) return 'none';
  for (const preset of REPEAT_PRESETS) {
    if (preset === 'none' || preset === 'custom') continue;
    if (sameRule(rule, presetRule(preset, anchor, calendar))) return preset;
  }
  return 'custom';
}

/** The rule if it is valid, else `null` (the editor shows its own errors). */
export function validRule(rule: RecurrenceRule | null): RecurrenceRuleValue | null {
  if (rule === null) return null;
  const parsed = recurrenceRuleSchema.safeParse(rule);
  return parsed.success ? parsed.data : null;
}

/** Up to `limit` next occurrences from `anchor` (empty for an invalid rule). */
export function upcomingDates(rule: RecurrenceRule | null, anchor: string, limit = 3): string[] {
  const valid = validRule(rule);
  if (valid === null) return [];
  try {
    return listRecurrences(valid, anchor, { limit }).map((o) => o.date);
  } catch {
    return [];
  }
}

/** Long weekday name of an ISO weekday (1 = Monday). */
export function weekdayName(weekday: number, locale: Locale, width: 'long' | 'short' = 'long') {
  // 2024-01-01 was a Monday.
  return new Intl.DateTimeFormat(getIntlLocale(locale), { weekday: width, timeZone: 'UTC' }).format(
    new Date(Date.UTC(2024, 0, weekday)),
  );
}

/** Month name in the user's calendar ("March" / "فروردین"). */
export function monthName(month: number, locale: Locale, calendar: CalendarSystem): string {
  const day =
    calendar === 'solar_hijri' ? solarHijriToDay(1405, month, 15) : gregorianToDay(2026, month, 15);
  const { year, month: m, day: d } = dayToGregorian(day);
  return new Intl.DateTimeFormat(getIntlLocale(locale), {
    month: 'long',
    calendar: getIntlCalendar(calendar),
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, m - 1, d, 12)));
}

/** A list joined the locale's way ("Mon, Wed and Fri" / "دوشنبه، چهارشنبه و جمعه"). */
export function joinList(items: string[], locale: Locale): string {
  return new Intl.ListFormat(getIntlLocale(locale), { type: 'conjunction' }).format(items);
}

/** Weekdays in the order of a week starting on `weekStart`. */
export function weekOrder(weekStart: RecurrenceRule['weekStart']): number[] {
  const first = weekStart === 'monday' ? 1 : weekStart === 'saturday' ? 6 : 7;
  return Array.from({ length: 7 }, (_, i) => ((first - 1 + i) % 7) + 1);
}
