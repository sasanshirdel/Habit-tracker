/**
 * Analytics metrics (backlog P6-01, ADR-0055, `docs/metrics.md` §7): the ids, families,
 * granularities and units of the metric registry, and the contract of the read API
 * (`GET /analytics/definitions`, `GET /analytics/metrics`). The definitions and the computations
 * live in `@habit/habit-engine` (`METRIC_REGISTRY`); this module is the shared vocabulary the web
 * app uses for labels (`analytics.metrics.<family>.<name>` messages) without importing the engine.
 */

/** Every metric id, in registry order (`<family>.<name>`). */
export const ANALYTICS_METRIC_IDS = [
  'habits.active',
  'habits.completed',
  'habits.missed',
  'habits.skipped',
  'habits.completion_rate',
  'habits.consistency',
  'habits.current_streak',
  'habits.longest_streak',
  'habits.weekday_completion',
  'habits.heatmap',
  'goals.active',
  'goals.completed',
  'goals.progress_average',
  'goals.on_track',
  'goals.off_track',
  'tasks.completed',
  'tasks.overdue',
  'tasks.on_time_rate',
  'focus.time',
  'focus.sessions',
] as const;
export type AnalyticsMetricId = (typeof ANALYTICS_METRIC_IDS)[number];

export const ANALYTICS_METRIC_FAMILIES = ['habits', 'goals', 'tasks', 'focus'] as const;
export type AnalyticsMetricFamily = (typeof ANALYTICS_METRIC_FAMILIES)[number];

/** Period lengths: a local date, a week from the user's week start, a month of their calendar. */
export const ANALYTICS_GRANULARITIES = ['day', 'week', 'month'] as const;
export type AnalyticsGranularity = (typeof ANALYTICS_GRANULARITIES)[number];

/**
 * What a value is:
 * - `count` — a whole number ≥ 0;
 * - `ratio` — 0..1 (not a percent), or `null` when there is nothing to divide;
 * - `seconds` — a whole number of seconds;
 * - `streak` — `{ day, period }`: lengths in scheduled days (day habits) and in weeks/months
 *   (frequency habits), each `null` when no habit of that kind counts;
 * - `by_weekday` — `{ "1".."7": { completed, missed, rate } }` (ISO weekdays, 1 = Monday);
 * - `by_date` — `{ "YYYY-MM-DD": count }` for every date of the period up to today.
 */
export const ANALYTICS_VALUE_UNITS = [
  'count',
  'ratio',
  'seconds',
  'streak',
  'by_weekday',
  'by_date',
] as const;
export type AnalyticsValueUnit = (typeof ANALYTICS_VALUE_UNITS)[number];

/** A metric value: a number, `null`, or a JSON object of values (see {@link AnalyticsValueUnit}). */
export type AnalyticsValue = number | null | { readonly [key: string]: AnalyticsValue };

export const ANALYTICS_LIMITS = {
  /** Longest `from`..`to` span of a metrics read, in days (inclusive). */
  rangeMaxDays: 366,
  /** Most metric ids one read may ask for. */
  idsMax: ANALYTICS_METRIC_IDS.length,
} as const;

/** `GET /analytics/definitions`: one metric of the registry. */
export interface AnalyticsMetricDefinition {
  id: AnalyticsMetricId;
  family: AnalyticsMetricFamily;
  /** Bumped when the formula changes; snapshots of an older version are recomputed. */
  version: number;
  unit: AnalyticsValueUnit;
  granularities: AnalyticsGranularity[];
  /** next-intl message key of the metric's name (`analytics.metrics.<family>.<name>`). */
  labelKey: string;
  /** The written definition (English, the same text as `docs/metrics.md` §7). */
  definition: string;
}

export interface AnalyticsDefinitionsResponse {
  metrics: AnalyticsMetricDefinition[];
}

/** Where a value came from: a stored snapshot of a closed period, or computed for this read. */
export type AnalyticsValueSource = 'snapshot' | 'live';

/** One period of one metric in a `GET /analytics/metrics` answer. */
export interface AnalyticsPeriodValue {
  /** First and last local date of the whole period (may reach beyond `from`/`to`). */
  start: string;
  end: string;
  /** The period ends before the user's today (its value no longer moves with the clock). */
  closed: boolean;
  source: AnalyticsValueSource;
  value: AnalyticsValue;
  /** When the value was computed (UTC ISO instant). */
  computedAt: string;
}

export interface AnalyticsMetricSeries {
  id: AnalyticsMetricId;
  unit: AnalyticsValueUnit;
  version: number;
  periods: AnalyticsPeriodValue[];
}

/** `GET /analytics/metrics?ids&period&from&to`. */
export interface AnalyticsMetricsResponse {
  granularity: AnalyticsGranularity;
  from: string;
  to: string;
  /** The user's local today in the profile time zone. */
  today: string;
  timeZone: string;
  weekStart: 'saturday' | 'sunday' | 'monday';
  calendar: 'gregorian' | 'solar_hijri';
  metrics: AnalyticsMetricSeries[];
}
