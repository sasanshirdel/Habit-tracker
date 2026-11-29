import { addDays, daysBetween, periodContaining } from '@habit/habit-engine';
import type {
  HabitDayStatus,
  HabitDetail,
  HabitScheduleVersion,
  HabitWeekRow,
  HabitWeekStart,
} from '@habit/shared-types';
import type { CalendarSystem } from '@habit/localization';

/**
 * Pure helpers of the habit detail page (backlog P3-09, ADR-0037): month grids in the user's
 * calendar (Solar Hijri or Gregorian) and week start, the heatmap's week columns, the stats
 * window, heatmap levels and the schedule in words. Local dates are ISO `YYYY-MM-DD` strings
 * (ADR-0028); calendars are display-only.
 */

export interface PeriodOptions {
  weekStart: HabitWeekStart;
  calendar: CalendarSystem;
}

/** Days of the stats window the user can choose (30, 90 or 365 days up to today). */
export const STAT_WINDOWS = [30, 90, 365] as const;
export type StatWindow = (typeof STAT_WINDOWS)[number];

/** The inclusive range of a window of `days` days ending today. */
export function windowRange(today: string, days: number): { from: string; to: string } {
  return { from: addDays(today, -(days - 1)), to: today };
}

/** The calendar month (user's calendar) containing `date`. */
export function monthRange(date: string, options: PeriodOptions): { start: string; end: string } {
  return periodContaining(date, 'month', options);
}

/** The first day of the month `delta` months before/after the one containing `date`. */
export function shiftMonth(date: string, delta: number, options: PeriodOptions): string {
  let { start, end } = monthRange(date, options);
  for (let i = 0; i < Math.abs(delta); i++) {
    const next = delta > 0 ? addDays(end, 1) : addDays(start, -1);
    ({ start, end } = monthRange(next, options));
  }
  return start;
}

/**
 * The weeks of a month as rows of seven cells, starting on the user's week start; days of the
 * neighbouring months are `null` (blank cells).
 */
export function monthGrid(date: string, options: PeriodOptions): (string | null)[][] {
  const { start, end } = monthRange(date, options);
  const first = periodContaining(start, 'week', options).start;
  const weeks: (string | null)[][] = [];
  for (let day = first; day <= end; day = addDays(day, 7)) {
    weeks.push(
      Array.from({ length: 7 }, (_, i) => {
        const d = addDays(day, i);
        return d >= start && d <= end ? d : null;
      }),
    );
  }
  return weeks;
}

/** The seven dates of the week containing `date` (for weekday headers). */
export function weekOf(date: string, options: PeriodOptions): string[] {
  const { start } = periodContaining(date, 'week', options);
  return Array.from({ length: 7 }, (_, i) => addDays(start, i));
}

/** Days the heatmap shows: the last 366 days up to today (one statuses read, ADR-0031 limit). */
export const HEATMAP_DAYS = 366;

/**
 * The heatmap's columns: one per week (user's week start), oldest first, each seven cells from
 * the week's first day; cells outside `from..to` are `null`.
 */
export function heatmapColumns(
  from: string,
  to: string,
  options: PeriodOptions,
): (string | null)[][] {
  const first = periodContaining(from, 'week', options).start;
  const columns: (string | null)[][] = [];
  for (let week = first; week <= to; week = addDays(week, 7)) {
    columns.push(
      Array.from({ length: 7 }, (_, i) => {
        const d = addDays(week, i);
        return d >= from && d <= to ? d : null;
      }),
    );
  }
  return columns;
}

/**
 * How a heatmap cell is drawn: completed days by intensity (0 = nothing yet … 4 = target met),
 * plus distinct patterns for missed and skipped and a blank for days the habit did not track —
 * never colour alone (each cell also carries its status as text).
 */
export type HeatLevel = 'none' | 'untracked' | 'missed' | 'skipped' | 'paused' | 0 | 1 | 2 | 3 | 4;

export function heatLevelOf(day: HabitDayStatus): HeatLevel {
  if (day.scheduleState === 'inactive') return 'untracked';
  if (day.timing === 'future') return 'none';
  switch (day.status) {
    case 'completed':
      return 4;
    case 'missed':
      return 'missed';
    case 'skipped':
      return 'skipped';
    case 'paused':
      return 'paused';
    case 'not_scheduled':
      return day.record && (day.record.value ?? 0) > 0 ? 2 : 'none';
    case 'due': {
      const percent = day.progress?.partial ? day.progress.percent : 0;
      if (percent >= 66) return 3;
      if (percent >= 33) return 2;
      if (percent > 0) return 1;
      return 0;
    }
  }
}

/** Counts of the heatmap's statuses, for its screen-reader summary. */
export function heatSummary(days: readonly HabitDayStatus[]) {
  const counts = { completed: 0, missed: 0, skipped: 0, scheduled: 0 };
  for (const day of days) {
    if (day.timing === 'future' || day.scheduleState === 'inactive') continue;
    if (day.status === 'completed') counts.completed++;
    else if (day.status === 'missed') counts.missed++;
    else if (day.status === 'skipped') counts.skipped++;
    if (day.scheduleState === 'due' || day.scheduleState === 'flexible') counts.scheduled++;
  }
  return counts;
}

/** Index of `date` in a status range that starts on `from` (dates are consecutive). */
export function dayIndex(from: string, date: string): number {
  return daysBetween(from, date);
}

/** The version in effect on the user's today (or the last one). */
export function currentVersionOf(detail: HabitDetail): HabitScheduleVersion | null {
  return (
    detail.scheduleVersions.find((v) => v.id === detail.currentVersionId) ??
    detail.scheduleVersions.at(-1) ??
    null
  );
}

/**
 * The habit as a weekly-matrix row, so the matrix's value editor and the create/edit dialog can
 * be reused on the detail page: only the habit, its versions and the current version are read
 * there; the week-specific fields are empty.
 */
export function editorRowOf(detail: HabitDetail): HabitWeekRow {
  const none = { length: 0, start: null, end: null, truncated: false };
  return {
    habit: detail.habit,
    currentVersionId: detail.currentVersionId,
    versions: detail.scheduleVersions,
    days: [],
    recordVersions: [],
    periods: [],
    currentStreak: none,
    longestStreak: none,
    recent: { completed: 0, missed: 0, skipped: 0, open: 0, rate: null },
  };
}

/** A schedule rule in words: the message key and its values (translated by the page). */
export type ScheduleWords =
  | { key: 'daily' }
  | { key: 'weekdays'; days: number[] }
  | { key: 'interval'; count: number }
  | { key: 'timesPerPeriod'; count: number; period: 'week' | 'month' }
  | { key: 'monthlyDays'; days: number[] };

export function scheduleWordsOf(version: HabitScheduleVersion): ScheduleWords {
  const rule = version.schedule;
  switch (rule.kind) {
    case 'daily':
      return { key: 'daily' };
    case 'weekdays':
      return { key: 'weekdays', days: rule.daysOfWeek };
    case 'interval':
      return { key: 'interval', count: rule.intervalDays };
    case 'times_per_period':
      return { key: 'timesPerPeriod', count: rule.timesPerPeriod, period: rule.period };
    case 'monthly_days':
      return { key: 'monthlyDays', days: rule.daysOfMonth };
  }
}

/** ISO weekday (1 = Monday … 7 = Sunday) as a date in a known week, for localized names. */
export function isoWeekdayDate(isoWeekday: number): string {
  // 2024-01-01 was a Monday.
  return addDays('2024-01-01', isoWeekday - 1);
}
