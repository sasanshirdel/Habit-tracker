/**
 * Insight detectors (backlog P6-03, ADR-0057, `docs/metrics.md` §8): rule-based, deterministic
 * observations about one user's habits and tasks, each backed by the numbers it rests on. Pure —
 * no I/O, no clock: the same {@link AnalyticsInput} always gives the same insights.
 *
 * Every number comes from the P6-01 metric registry (`computeAnalytics`): per-habit values are
 * the registry's metrics over an input holding that one habit, so they sum to the user's totals.
 * Ranges are whole weeks (the user's week start) that ended before today, so a running week never
 * moves a statement during the day.
 *
 * Confidence comes only from the explicit thresholds in {@link INSIGHT_RULES}: below a
 * detector's minimum data it produces nothing; `high` needs every high threshold. Statements are
 * descriptive (counts, shares, a comparison of two ranges) — never a cause, never a judgment.
 */
import type {
  AnalyticsMetricId,
  Insight,
  InsightActionTarget,
  InsightConfidence,
  InsightEvidenceSide,
  InsightRange,
  InsightSubject,
  InsightType,
} from '@habit/shared-types';
import { INSIGHT_LIMITS, INSIGHT_TYPES } from '@habit/shared-types';
import {
  AnalyticsInputError,
  computeAnalytics,
  metricPeriods,
  type AnalyticsHabitInput,
  type AnalyticsInput,
  type MetricPeriod,
} from './analytics.js';
import { addDays, isLocalDate } from './dates.js';
import { periodContaining } from './periods.js';

/** Bumped whenever a rule or threshold below changes (answered as `rulesVersion`). */
export const INSIGHT_RULES_VERSION = 1;

/**
 * Every threshold of every detector. "Judged" = completed + missed occurrences (registry
 * `habits.completed` + `habits.missed`); open, skipped, paused and unscheduled days are not data.
 */
export const INSIGHT_RULES = Object.freeze({
  /** High / low completion of one habit over the last `weeks` closed weeks. */
  completion: Object.freeze({
    weeks: 4,
    highShare: 0.8,
    lowShare: 0.4,
    /** Fewer judged occurrences → no insight. */
    minJudged: 8,
    mediumJudged: 14,
    highJudged: 28,
    /** `high` also needs judged occurrences in every one of the weeks. */
    highPeriods: 4,
  }),
  /** Overall habit completion of the last `weeks` closed weeks vs the `weeks` before. */
  trend: Object.freeze({
    weeks: 6,
    /** Smallest change of the share (0..1) that is reported. */
    minChange: 0.15,
    highChange: 0.2,
    /** Each window: fewer judged occurrences or weeks with data → no insight. */
    minJudged: 10,
    minPeriods: 3,
    mediumJudged: 20,
    mediumPeriods: 4,
    highJudged: 40,
    highPeriods: 6,
  }),
  /** One weekday of one day habit below its other scheduled days over `weeks` closed weeks. */
  weekday: Object.freeze({
    weeks: 12,
    /** The weekday's share is at least this much below the other days' share. */
    minGap: 0.3,
    highGap: 0.4,
    minMissed: 3,
    /** Judged dates of that weekday. */
    minSamples: 4,
    mediumSamples: 6,
    highSamples: 10,
    /** Judged dates of the other weekdays together. */
    minOtherSamples: 12,
    highOtherSamples: 30,
  }),
  /** Open tasks overdue or due within `horizonDays` vs tasks completed per week before. */
  overload: Object.freeze({
    horizonDays: 7,
    historyWeeks: 6,
    minOpen: 5,
    /** Open ≥ ratio × max(1, completed per week). */
    minRatio: 1.5,
    highRatio: 2,
    /** Weeks of task history (since the first task was created); fewer → no insight. */
    minHistoryWeeks: 4,
    /** Tasks completed over the history weeks. */
    mediumCompleted: 6,
    highCompleted: 12,
  }),
  /** Success measures are checked over this many weeks after the insight. */
  followUpWeeks: 4,
});

export interface DetectInsightsOptions {
  /** Most insights answered (default {@link INSIGHT_LIMITS.maxInsights}). */
  maxInsights?: number;
}

const CONFIDENCE_RANK: Record<InsightConfidence, number> = { high: 0, medium: 1, low: 2 };
const TYPE_RANK = new Map<InsightType, number>(INSIGHT_TYPES.map((t, i) => [t, i]));

/** `high` only when the medium checks also hold; nothing (null) below the minimum. */
export function confidenceOf(checks: {
  min: boolean;
  medium: boolean;
  high: boolean;
}): InsightConfidence | null {
  if (!checks.min) return null;
  if (checks.medium && checks.high) return 'high';
  if (checks.medium) return 'medium';
  return 'low';
}

/** Rounds a share to whole percent steps (0..1) so params print like the evidence. */
const pct = (share: number): number => Math.round(share * 100) / 100;
const ratio = (part: number, whole: number): number => (whole === 0 ? 0 : part / whole);

/** The `count` closed weeks before today's week, oldest first. */
export function closedWeeks(
  input: Pick<AnalyticsInput, 'today' | 'weekStart' | 'calendar'>,
  count: number,
): MetricPeriod[] {
  const current = periodContaining(input.today, 'week', input);
  const end = addDays(current.start, -1);
  const start = addDays(current.start, -7 * count);
  return metricPeriods('week', start, end, input);
}

const rangeOf = (periods: readonly MetricPeriod[]): InsightRange => ({
  from: periods[0]!.start,
  to: periods.at(-1)!.end,
});

interface WeekCounts {
  completed: number;
  missed: number;
  weekday: Record<string, { completed: number; missed: number }>;
}

interface HabitSeries {
  habit: AnalyticsHabitInput;
  /** Per closed week (the `weekday.weeks` window, oldest first). */
  weeks: WeekCounts[];
}

const asNumber = (v: unknown): number => (typeof v === 'number' ? v : 0);

function habitSeries(
  input: AnalyticsInput,
  habit: AnalyticsHabitInput,
  periods: MetricPeriod[],
): HabitSeries {
  const one: AnalyticsInput = {
    ...input,
    habits: [habit],
    goals: [],
    tasks: [],
    focusSegments: [],
  };
  const ids: AnalyticsMetricId[] = [
    'habits.completed',
    'habits.missed',
    'habits.weekday_completion',
  ];
  const [completed, missed, weekday] = computeAnalytics(one, ids, periods);
  return {
    habit,
    weeks: periods.map((_, i) => {
      const byDay = (weekday!.periods[i]!.value ?? {}) as Record<
        string,
        { completed?: unknown; missed?: unknown }
      >;
      const days: WeekCounts['weekday'] = {};
      for (let w = 1; w <= 7; w += 1) {
        const cell = byDay[String(w)] ?? {};
        days[String(w)] = { completed: asNumber(cell.completed), missed: asNumber(cell.missed) };
      }
      return {
        completed: asNumber(completed!.periods[i]!.value),
        missed: asNumber(missed!.periods[i]!.value),
        weekday: days,
      };
    }),
  };
}

function side(
  periods: MetricPeriod[],
  weeks: readonly WeekCounts[],
): InsightEvidenceSide & { completed: number; missed: number; share: number } {
  let completed = 0;
  let missed = 0;
  let periodsWithData = 0;
  for (const w of weeks) {
    completed += w.completed;
    missed += w.missed;
    if (w.completed + w.missed > 0) periodsWithData += 1;
  }
  const judged = completed + missed;
  const share = ratio(completed, judged);
  return {
    range: rangeOf(periods),
    sampleSize: judged,
    periodsWithData,
    values: { completed, missed, judged, share },
    completed,
    missed,
    share,
  };
}

const strip = (s: ReturnType<typeof side>): InsightEvidenceSide => ({
  range: s.range,
  sampleSize: s.sampleSize,
  periodsWithData: s.periodsWithData,
  values: s.values,
});

function subjectKey(subject: InsightSubject): string {
  return `${subject.kind}:${subject.id ?? '-'}`;
}

interface Draft {
  type: InsightType;
  subject: InsightSubject;
  metricId: AnalyticsMetricId;
  confidence: InsightConfidence;
  evidence: InsightEvidenceSide;
  comparison: InsightEvidenceSide | null;
  description: Record<string, number>;
  action: { target: InsightActionTarget; params?: Record<string, number> };
  success: Record<string, number>;
}

function build(d: Draft): Insight {
  const key = `${d.type}:${subjectKey(d.subject)}`;
  const range = d.evidence.range;
  const base = `insights.types.${d.type}`;
  return {
    id: `v${INSIGHT_RULES_VERSION}:${key}:${range.from}..${range.to}`,
    key,
    type: d.type,
    subject: d.subject,
    metricId: d.metricId,
    confidence: d.confidence,
    range,
    evidence: { ...d.evidence, comparison: d.comparison },
    description: { key: `${base}.description`, params: d.description },
    action: { key: `${base}.action`, params: d.action.params ?? {}, target: d.action.target },
    successMeasure: { key: `${base}.success`, params: d.success },
  };
}

/** A habit the per-habit detectors look at: tracked today (not archived, not ended). */
function current(habit: AnalyticsHabitInput, today: string): boolean {
  return habit.archivedOn == null && (habit.endsOn == null || habit.endsOn >= today);
}

// ── detectors ──────────────────────────────────────────────────────────────────────────────────

/** High / low completion of one habit over the last {@link INSIGHT_RULES.completion} weeks. */
function detectCompletion(series: HabitSeries, periods: MetricPeriod[]): Draft | null {
  const r = INSIGHT_RULES.completion;
  const recent = periods.slice(-r.weeks);
  const s = side(recent, series.weeks.slice(-r.weeks));
  const type: InsightType | null =
    s.share >= r.highShare ? 'high_completion' : s.share <= r.lowShare ? 'low_completion' : null;
  if (type === null) return null;
  const confidence = confidenceOf({
    min: s.sampleSize >= r.minJudged,
    medium: s.sampleSize >= r.mediumJudged,
    high: s.sampleSize >= r.highJudged && s.periodsWithData >= r.highPeriods,
  });
  if (confidence === null) return null;
  const target =
    type === 'high_completion' ? r.highShare : Math.min(1, Math.ceil((s.share + 0.2) * 20) / 20);
  return {
    type,
    subject: { kind: 'habit', id: series.habit.id, name: null },
    metricId: 'habits.completion_rate',
    confidence,
    evidence: strip(s),
    comparison: null,
    description: {
      completedCount: s.completed,
      judgedCount: s.sampleSize,
      share: pct(s.share),
      weeks: r.weeks,
    },
    action: { target: 'habit' },
    success: { targetShare: target, weeks: INSIGHT_RULES.followUpWeeks },
  };
}

/** One weekday of a day habit clearly below the habit's other scheduled days. */
function detectMissedWeekday(series: HabitSeries, periods: MetricPeriod[]): Draft | null {
  const r = INSIGHT_RULES.weekday;
  const window = periods.slice(-r.weeks);
  const weeks = series.weeks.slice(-r.weeks);
  const totals: Record<string, { completed: number; missed: number; weeks: number }> = {};
  for (let w = 1; w <= 7; w += 1) totals[String(w)] = { completed: 0, missed: 0, weeks: 0 };
  for (const week of weeks) {
    for (let w = 1; w <= 7; w += 1) {
      const cell = week.weekday[String(w)]!;
      const t = totals[String(w)]!;
      t.completed += cell.completed;
      t.missed += cell.missed;
      if (cell.completed + cell.missed > 0) t.weeks += 1;
    }
  }
  let best: Draft | null = null;
  let bestGap = -1;
  for (let w = 1; w <= 7; w += 1) {
    const day = totals[String(w)]!;
    const samples = day.completed + day.missed;
    let otherCompleted = 0;
    let otherMissed = 0;
    let otherWeeks = 0;
    for (const week of weeks) {
      let any = false;
      for (let o = 1; o <= 7; o += 1) {
        if (o === w) continue;
        const cell = week.weekday[String(o)]!;
        otherCompleted += cell.completed;
        otherMissed += cell.missed;
        if (cell.completed + cell.missed > 0) any = true;
      }
      if (any) otherWeeks += 1;
    }
    const otherSamples = otherCompleted + otherMissed;
    if (samples === 0 || otherSamples === 0) continue;
    const share = ratio(day.completed, samples);
    const otherShare = ratio(otherCompleted, otherSamples);
    const gap = otherShare - share;
    if (gap < r.minGap || day.missed < r.minMissed) continue;
    const confidence = confidenceOf({
      min: samples >= r.minSamples && otherSamples >= r.minOtherSamples,
      medium: samples >= r.mediumSamples,
      high: samples >= r.highSamples && otherSamples >= r.highOtherSamples && gap >= r.highGap,
    });
    if (confidence === null) continue;
    // The largest gap wins; ties go to the lower ISO weekday (deterministic).
    if (gap <= bestGap) continue;
    bestGap = gap;
    const range = rangeOf(window);
    best = {
      type: 'missed_weekday',
      subject: { kind: 'habit', id: series.habit.id, name: null },
      metricId: 'habits.weekday_completion',
      confidence,
      evidence: {
        range,
        sampleSize: samples,
        periodsWithData: day.weeks,
        values: {
          weekday: w,
          completed: day.completed,
          missed: day.missed,
          judged: samples,
          share,
        },
      },
      comparison: {
        range,
        sampleSize: otherSamples,
        periodsWithData: otherWeeks,
        values: {
          completed: otherCompleted,
          missed: otherMissed,
          judged: otherSamples,
          share: otherShare,
        },
      },
      description: {
        weekday: w,
        completedCount: day.completed,
        judgedCount: samples,
        share: pct(share),
        otherShare: pct(otherShare),
        weeks: r.weeks,
      },
      action: { target: 'habit', params: { weekday: w } },
      success: {
        weekday: w,
        targetShare: Math.min(1, Math.ceil(((share + otherShare) / 2) * 20) / 20),
        weeks: INSIGHT_RULES.followUpWeeks,
      },
    };
  }
  return best;
}

/** Overall habit completion of the recent weeks against the weeks before. */
function detectTrend(all: readonly HabitSeries[], periods: MetricPeriod[]): Draft | null {
  const r = INSIGHT_RULES.trend;
  if (periods.length < 2 * r.weeks) return null;
  const window = periods.slice(-2 * r.weeks);
  const sumWeeks = (from: number, to: number): WeekCounts[] => {
    const offset = periods.length - 2 * r.weeks;
    const out: WeekCounts[] = [];
    for (let i = from; i < to; i += 1) {
      let completed = 0;
      let missed = 0;
      for (const s of all) {
        completed += s.weeks[offset + i]!.completed;
        missed += s.weeks[offset + i]!.missed;
      }
      out.push({ completed, missed, weekday: {} });
    }
    return out;
  };
  const earlier = side(window.slice(0, r.weeks), sumWeeks(0, r.weeks));
  const recent = side(window.slice(r.weeks), sumWeeks(r.weeks, 2 * r.weeks));
  const change = recent.share - earlier.share;
  if (Math.abs(change) < r.minChange) return null;
  const each = (min: number, periodsMin: number) =>
    earlier.sampleSize >= min &&
    recent.sampleSize >= min &&
    earlier.periodsWithData >= periodsMin &&
    recent.periodsWithData >= periodsMin;
  const confidence = confidenceOf({
    min: each(r.minJudged, r.minPeriods),
    medium: each(r.mediumJudged, r.mediumPeriods),
    high: each(r.highJudged, r.highPeriods) && Math.abs(change) >= r.highChange,
  });
  if (confidence === null) return null;
  const up = change > 0;
  return {
    type: up ? 'completion_trend_up' : 'completion_trend_down',
    subject: { kind: 'habits', id: null, name: null },
    metricId: 'habits.completion_rate',
    confidence,
    evidence: strip(recent),
    comparison: strip(earlier),
    description: {
      recentShare: pct(recent.share),
      earlierShare: pct(earlier.share),
      recentJudged: recent.sampleSize,
      earlierJudged: earlier.sampleSize,
      weeks: r.weeks,
    },
    action: { target: 'overview' },
    success: {
      targetShare: up ? pct(recent.share) : pct(earlier.share),
      weeks: INSIGHT_RULES.followUpWeeks,
    },
  };
}

/** More open tasks overdue or due soon than the user usually completes in a week. */
function detectOverload(input: AnalyticsInput): Draft | null {
  const r = INSIGHT_RULES.overload;
  if (input.tasks.length === 0) return null;
  const history = closedWeeks(input, r.historyWeeks);
  const today = input.today;
  const horizonEnd = addDays(today, r.horizonDays - 1);
  const onlyTasks: AnalyticsInput = { ...input, habits: [], goals: [], focusSegments: [] };
  const [overdueSeries] = computeAnalytics(
    onlyTasks,
    ['tasks.overdue'],
    [{ granularity: 'day', start: today, end: today }],
  );
  const overdue = asNumber(overdueSeries!.periods[0]!.value);
  const dueSoon = input.tasks.filter(
    (t) =>
      (t.status === 'todo' || t.status === 'in_progress') &&
      t.archivedOn === null &&
      t.dueDate !== null &&
      t.dueDate >= today &&
      t.dueDate <= horizonEnd,
  ).length;
  const open = overdue + dueSoon;
  if (open < r.minOpen) return null;
  let firstCreated = input.tasks[0]!.createdOn;
  for (const t of input.tasks) if (t.createdOn < firstCreated) firstCreated = t.createdOn;
  const covered = history.filter((p) => p.end >= firstCreated);
  if (covered.length < r.minHistoryWeeks) return null;
  const [completedSeries] = computeAnalytics(onlyTasks, ['tasks.completed'], covered);
  const perWeekCounts = completedSeries!.periods.map((p) => asNumber(p.value));
  const completed = perWeekCounts.reduce((a, b) => a + b, 0);
  const perWeek = completed / covered.length;
  const loadRatio = open / Math.max(1, perWeek);
  if (loadRatio < r.minRatio) return null;
  const confidence = confidenceOf({
    min: true,
    medium: completed >= r.mediumCompleted,
    high:
      completed >= r.highCompleted && covered.length >= r.historyWeeks && loadRatio >= r.highRatio,
  });
  if (confidence === null) return null;
  const perWeekRounded = Math.round(perWeek * 10) / 10;
  return {
    type: 'task_overload',
    subject: { kind: 'tasks', id: null, name: null },
    metricId: 'tasks.overdue',
    confidence,
    evidence: {
      range: { from: today, to: horizonEnd },
      sampleSize: open,
      periodsWithData: 0,
      values: { overdue, dueSoon, open, horizonDays: r.horizonDays },
    },
    comparison: {
      range: rangeOf(covered),
      sampleSize: completed,
      periodsWithData: perWeekCounts.filter((c) => c > 0).length,
      values: { completed, weeks: covered.length, perWeek: perWeekRounded },
    },
    description: {
      overdueCount: overdue,
      dueSoonCount: dueSoon,
      horizonDays: r.horizonDays,
      perWeek: perWeekRounded,
      weeks: covered.length,
    },
    action: { target: 'tasks' },
    success: {
      targetCount: Math.max(1, Math.ceil(perWeek)),
      horizonDays: r.horizonDays,
      weeks: 2,
    },
  };
}

/** Closed weeks the detectors read (the longest window), oldest first. */
export const INSIGHT_WINDOW_WEEKS = Math.max(
  INSIGHT_RULES.weekday.weeks,
  2 * INSIGHT_RULES.trend.weeks,
);

/**
 * Every insight for `input` (one user's data as of `input.today`), highest confidence first, then
 * {@link INSIGHT_TYPES} order, then subject id. Habit subjects carry `name: null` (the caller
 * adds the name). Throws {@link AnalyticsInputError} for a bad input.
 */
export function detectInsights(
  input: AnalyticsInput,
  options: DetectInsightsOptions = {},
): Insight[] {
  if (!isLocalDate(input.today)) throw new AnalyticsInputError('today must be a local date');
  const maxInsights = options.maxInsights ?? INSIGHT_LIMITS.maxInsights;
  const periods = closedWeeks(input, INSIGHT_WINDOW_WEEKS);
  const started = [...input.habits]
    .filter((h) => h.startsOn <= periods.at(-1)!.end)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const series = started.map((h) => habitSeries(input, h, periods));
  const drafts: Draft[] = [];
  const trend = detectTrend(series, periods);
  if (trend) drafts.push(trend);
  for (const s of series
    .filter((x) => current(x.habit, input.today))
    .slice(0, INSIGHT_LIMITS.maxHabits)) {
    const completion = detectCompletion(s, periods);
    if (completion) drafts.push(completion);
    const weekday = detectMissedWeekday(s, periods);
    if (weekday) drafts.push(weekday);
  }
  const overload = detectOverload(input);
  if (overload) drafts.push(overload);
  return drafts
    .map(build)
    .sort(
      (a, b) =>
        CONFIDENCE_RANK[a.confidence] - CONFIDENCE_RANK[b.confidence] ||
        TYPE_RANK.get(a.type)! - TYPE_RANK.get(b.type)! ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    )
    .slice(0, maxInsights);
}
