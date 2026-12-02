import { addDays, periodContaining, type PeriodOptions } from '@habit/habit-engine';
import type {
  AnalyticsGranularity,
  AnalyticsMetricId,
  AnalyticsMetricsResponse,
  AnalyticsPeriodValue,
  AnalyticsValue,
} from '@habit/shared-types';
import { ANALYTICS_MAX_DAYS } from '@habit/shared-validation';

/**
 * Pure helpers of the performance dashboard (backlog P6-02, ADR-0056). Every number comes from
 * `GET /analytics/metrics` (the P6-01 registry, ADR-0055). The browser only **merges** the
 * periods of one answer, and only where the merge is exact under the registry's definitions:
 *
 * - counts and seconds are summed (each occurrence, task, block or second belongs to one period);
 * - the completion rate is the pooled ratio of the summed completed and missed counts (the
 *   registry's own formula);
 * - weekday rows sum completed / missed per weekday and pool their rate the same way;
 * - heatmap dates are united (each date belongs to one period);
 * - "as of" metrics (active habits and goals, streaks, goal progress and track, overdue tasks)
 *   take the value of the **last** period, i.e. as of the end of the range;
 * - consistency and the on-time rate cannot be merged exactly (a mean of per-habit rates; a
 *   ratio whose denominator is not returned), so they are shown only for a single period.
 */

export const DASHBOARD_MODES = ['week', 'month', 'custom'] as const;
export type DashboardMode = (typeof DASHBOARD_MODES)[number];

export type DashboardSelection =
  { mode: 'week' } | { mode: 'month' } | { mode: 'custom'; from: string; to: string };

/** Weeks of the heatmap: about half a year on wider screens, a quarter on phones. */
export const HEATMAP_WEEKS = { wide: 26, narrow: 13 } as const;

/** The trend's granularity switch and how many periods it shows outside a custom range. */
export const TREND_GRANULARITIES = ['day', 'week', 'month'] as const;
export const TREND_PERIODS: Record<AnalyticsGranularity, number> = { day: 30, week: 12, month: 12 };

/** First day of the `count` whole periods ending with the one containing `today`. */
export function trendStart(
  granularity: AnalyticsGranularity,
  today: string,
  count: number,
  options: PeriodOptions,
): string {
  if (granularity === 'day') return addDays(today, -(count - 1));
  if (granularity === 'week') {
    return addDays(periodContaining(today, 'week', options).start, -7 * (count - 1));
  }
  let start = periodContaining(today, 'month', options).start;
  for (let i = 1; i < count; i++)
    start = periodContaining(addDays(start, -1), 'month', options).start;
  return start;
}

const DAY_MS = 86_400_000;

/** Inclusive length of a local-date range in days (`NaN` for malformed dates). */
export function rangeDays(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;
}

/** A custom range is valid when both dates are given, in order, at most 366 days long. */
export function isValidRange(from: string, to: string): boolean {
  const days = rangeDays(from, to);
  return Number.isFinite(days) && days >= 1 && days <= ANALYTICS_MAX_DAYS;
}

/** Query of the summary read: the period containing today, or the custom range in whole weeks. */
export function summaryQuery(selection: DashboardSelection, today: string) {
  if (selection.mode === 'custom') {
    return { period: 'week' as const, from: selection.from, to: selection.to };
  }
  return { period: selection.mode, from: today, to: today };
}

/** Query of the completion trend: 30 days / 12 weeks / 12 months to today, or the custom range. */
export function trendQuery(
  selection: DashboardSelection,
  granularity: AnalyticsGranularity,
  today: string,
  options: PeriodOptions,
) {
  const ids = 'habits.completion_rate,habits.completed,habits.missed';
  if (selection.mode === 'custom') {
    return { ids, period: granularity, from: selection.from, to: selection.to };
  }
  return {
    ids,
    period: granularity,
    from: trendStart(granularity, today, TREND_PERIODS[granularity], options),
    to: today,
  };
}

/** Query of the heatmap: the last `weeks` weeks to today, or the custom range. */
export function heatmapQuery(selection: DashboardSelection, today: string, weeks: number) {
  if (selection.mode === 'custom') {
    return {
      ids: 'habits.heatmap',
      period: 'week' as const,
      from: selection.from,
      to: selection.to,
    };
  }
  return {
    ids: 'habits.heatmap',
    period: 'week' as const,
    from: addDays(today, -(weeks * 7 - 1)),
    to: today,
  };
}

/** The periods of one metric in an answer (empty when the metric is missing). */
export function periodsOf(
  response: AnalyticsMetricsResponse,
  id: AnalyticsMetricId,
): AnalyticsPeriodValue[] {
  return response.metrics.find((m) => m.id === id)?.periods ?? [];
}

const asNumber = (value: AnalyticsValue | undefined): number | null =>
  typeof value === 'number' ? value : null;

/** Sum of a count / seconds metric over every period (0 without periods). */
export function sumOf(response: AnalyticsMetricsResponse, id: AnalyticsMetricId): number {
  return periodsOf(response, id).reduce((total, p) => total + (asNumber(p.value) ?? 0), 0);
}

/** The value of the last period (as of the end of the range), or `null`. */
export function lastOf(response: AnalyticsMetricsResponse, id: AnalyticsMetricId): AnalyticsValue {
  return periodsOf(response, id).at(-1)?.value ?? null;
}

/** A ratio shown only for a single period (see the module comment); `null` otherwise. */
export function singleRatio(response: AnalyticsMetricsResponse, id: AnalyticsMetricId) {
  const periods = periodsOf(response, id);
  return periods.length === 1 ? asNumber(periods[0]!.value) : null;
}

/** completed ÷ (completed + missed), or `null` when nothing was judged. */
export function pooledRate(completed: number, missed: number): number | null {
  return completed + missed === 0 ? null : completed / (completed + missed);
}

export interface StreakValue {
  day: number | null;
  period: number | null;
}

export function streakOf(value: AnalyticsValue): StreakValue {
  if (value === null || typeof value !== 'object') return { day: null, period: null };
  return { day: asNumber(value.day), period: asNumber(value.period) };
}

/** The dashboard's summary of one answer. */
export interface DashboardSummary {
  /** First and last local date covered by the answer's whole periods. */
  start: string | null;
  end: string | null;
  periods: number;
  habits: {
    active: number;
    completed: number;
    missed: number;
    skipped: number;
    completionRate: number | null;
    /** Only for a single period (`null` and `merged: true` for a custom range). */
    consistency: number | null;
    currentStreak: StreakValue;
    longestStreak: StreakValue;
  };
  goals: {
    active: number;
    completed: number;
    progressAverage: number | null;
    onTrack: number;
    offTrack: number;
  };
  tasks: { completed: number; overdue: number; onTimeRate: number | null };
  focus: { seconds: number; sessions: number };
  /** More than one period was merged (a custom range). */
  merged: boolean;
}

export function summarize(response: AnalyticsMetricsResponse): DashboardSummary {
  const anchor = periodsOf(response, 'habits.active');
  const completed = sumOf(response, 'habits.completed');
  const missed = sumOf(response, 'habits.missed');
  return {
    start: anchor[0]?.start ?? null,
    end: anchor.at(-1)?.end ?? null,
    periods: anchor.length,
    habits: {
      active: asNumber(lastOf(response, 'habits.active')) ?? 0,
      completed,
      missed,
      skipped: sumOf(response, 'habits.skipped'),
      completionRate:
        anchor.length === 1
          ? asNumber(lastOf(response, 'habits.completion_rate'))
          : pooledRate(completed, missed),
      consistency: singleRatio(response, 'habits.consistency'),
      currentStreak: streakOf(lastOf(response, 'habits.current_streak')),
      longestStreak: streakOf(lastOf(response, 'habits.longest_streak')),
    },
    goals: {
      active: asNumber(lastOf(response, 'goals.active')) ?? 0,
      completed: sumOf(response, 'goals.completed'),
      progressAverage: asNumber(lastOf(response, 'goals.progress_average')),
      onTrack: asNumber(lastOf(response, 'goals.on_track')) ?? 0,
      offTrack: asNumber(lastOf(response, 'goals.off_track')) ?? 0,
    },
    tasks: {
      completed: sumOf(response, 'tasks.completed'),
      overdue: asNumber(lastOf(response, 'tasks.overdue')) ?? 0,
      onTimeRate: singleRatio(response, 'tasks.on_time_rate'),
    },
    focus: { seconds: sumOf(response, 'focus.time'), sessions: sumOf(response, 'focus.sessions') },
    merged: anchor.length > 1,
  };
}

/** Which sections have nothing to show (a new user sees every one empty). */
export function emptySections(summary: DashboardSummary) {
  const h = summary.habits;
  const g = summary.goals;
  return {
    habits: h.active === 0 && h.completed === 0 && h.missed === 0 && h.skipped === 0,
    goals: g.active === 0 && g.completed === 0,
    tasks: summary.tasks.completed === 0 && summary.tasks.overdue === 0,
    focus: summary.focus.seconds === 0 && summary.focus.sessions === 0,
  };
}

export interface WeekdayRow {
  /** ISO weekday, 1 = Monday … 7 = Sunday. */
  weekday: number;
  completed: number;
  missed: number;
  rate: number | null;
}

const ISO_OF_WEEK_START = { monday: 1, saturday: 6, sunday: 7 } as const;

/** ISO weekdays in the order of the user's week start. */
export function weekdayOrder(weekStart: keyof typeof ISO_OF_WEEK_START): number[] {
  const first = ISO_OF_WEEK_START[weekStart];
  return Array.from({ length: 7 }, (_, i) => ((first - 1 + i) % 7) + 1);
}

/** The weekday comparison of an answer, summed over its periods, in week-start order. */
export function weekdayRows(response: AnalyticsMetricsResponse): WeekdayRow[] {
  const totals = new Map<number, { completed: number; missed: number }>();
  for (const p of periodsOf(response, 'habits.weekday_completion')) {
    if (p.value === null || typeof p.value !== 'object') continue;
    for (const [key, cell] of Object.entries(p.value)) {
      if (cell === null || typeof cell !== 'object') continue;
      const weekday = Number(key);
      const row = totals.get(weekday) ?? { completed: 0, missed: 0 };
      row.completed += asNumber(cell.completed) ?? 0;
      row.missed += asNumber(cell.missed) ?? 0;
      totals.set(weekday, row);
    }
  }
  return weekdayOrder(response.weekStart).map((weekday) => {
    const row = totals.get(weekday) ?? { completed: 0, missed: 0 };
    return { weekday, ...row, rate: pooledRate(row.completed, row.missed) };
  });
}

/** Heatmap counts by date (united over the periods) and the range they cover. */
export function heatmapCounts(response: AnalyticsMetricsResponse) {
  const counts = new Map<string, number>();
  for (const p of periodsOf(response, 'habits.heatmap')) {
    if (p.value === null || typeof p.value !== 'object') continue;
    for (const [date, count] of Object.entries(p.value)) {
      const n = asNumber(count);
      if (n !== null) counts.set(date, n);
    }
  }
  const periods = periodsOf(response, 'habits.heatmap');
  const first = periods[0]?.start ?? response.from;
  const lastEnd = periods.at(-1)?.end ?? response.to;
  return {
    counts,
    from: first,
    to: lastEnd < response.today ? lastEnd : response.today,
  };
}

/** Heat level 0..4 of a count against the range's maximum (0 only for nothing done). */
export function heatLevel(count: number, max: number): 0 | 1 | 2 | 3 | 4 {
  if (count <= 0 || max <= 0) return 0;
  return Math.min(4, Math.max(1, Math.ceil((count / max) * 4))) as 1 | 2 | 3 | 4;
}

export interface TrendPoint {
  start: string;
  end: string;
  rate: number | null;
  completed: number;
  missed: number;
}

/** The completion trend: one point per period, oldest first. */
export function trendPoints(response: AnalyticsMetricsResponse): TrendPoint[] {
  const completed = periodsOf(response, 'habits.completed');
  const missed = periodsOf(response, 'habits.missed');
  return periodsOf(response, 'habits.completion_rate').map((p, i) => ({
    start: p.start,
    end: p.end,
    rate: asNumber(p.value),
    completed: asNumber(completed[i]?.value) ?? 0,
    missed: asNumber(missed[i]?.value) ?? 0,
  }));
}
