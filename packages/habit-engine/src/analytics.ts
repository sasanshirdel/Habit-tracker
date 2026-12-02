/**
 * The metric registry (backlog P6-01, ADR-0055, `docs/metrics.md` §5): every number the analytics
 * dashboard shows, with its written definition and one pure compute function. Pure and
 * deterministic — no I/O, no clock: the caller passes a typed snapshot of one user's data and the
 * user's today, and the same input always gives the same values.
 *
 * The registry composes the engine's existing computations rather than re-deriving them:
 * the units of `computeMetrics` (P3-05; `completionSeries`, `streaksAsOf`) for completion and
 * streaks, `computeStatuses` (P3-04) for day statuses,
 * `summarizeProgress` (P4-02) for goal progress and `focusAnalytics` (P5-02) for focus time.
 *
 * Periods are local dates of the profile time zone: a day, the week containing it from the user's
 * week start, or the month of the user's calendar (Gregorian or Solar Hijri). A period may start
 * on or before today; the part after today is never counted ("up to today").
 */
import {
  ANALYTICS_METRIC_IDS,
  type AnalyticsGranularity,
  type AnalyticsMetricDefinition,
  type AnalyticsMetricFamily,
  type AnalyticsMetricId,
  type AnalyticsValue,
  type AnalyticsValueUnit,
  type GoalStatus,
} from '@habit/shared-types';
import type { CalendarSystem, WeekStart } from '@habit/localization';
import { addDays, daysBetween, isLocalDate, isoWeekdayOf, parseLocalDate } from './dates.js';
import { focusAnalytics, type FocusAnalyticsSegment } from './focus-analytics.js';
import { summarizeProgress, type ProgressEntryFact } from './goal-progress.js';
import {
  completionSeries,
  streaksAsOf,
  type CompletionSummary,
  type MetricsInput,
} from './metrics.js';
import { assertCalendar, assertWeekStart, periodContaining } from './periods.js';
import { computeStatuses } from './status.js';
import type { ReviewTaskStatus } from './reviews.js';
import { isTimeZone } from './time-zone.js';

export const ANALYTICS_ENGINE_LIMITS = {
  /** Most periods one computation takes (a year of days, plus one). */
  maxPeriods: 367,
} as const;

/** A habit as the registry reads it: the inputs of `computeMetrics` without window and today. */
export interface AnalyticsHabitInput extends Omit<
  MetricsInput,
  'range' | 'today' | 'weekStart' | 'calendar' | 'historyMaxDays'
> {
  id: string;
}

/** A goal as the registry reads it. Dates are local dates of the profile time zone. */
export interface AnalyticsGoalInput {
  id: string;
  status: GoalStatus;
  startDate: string;
  targetDate: string | null;
  targetValue: number | null;
  targetUnit: string | null;
  /** Local date of `completedAt`, or `null`. */
  completedOn: string | null;
  /** Local date of `archivedAt`, or `null`. */
  archivedOn: string | null;
  /** Every progress entry (with its entry date), corrections and voids included. */
  entries: readonly ProgressEntryFact[];
  /** Every milestone: the local date it was done on, or `null` while not done. */
  milestones: readonly { completedOn: string | null }[];
}

/** A task (top-level or subtask) as the registry reads it. */
export interface AnalyticsTaskInput {
  id: string;
  status: ReviewTaskStatus;
  /** Local date of `createdAt`. */
  createdOn: string;
  dueDate: string | null;
  /** Local date of `completedAt`, or `null`. */
  completedOn: string | null;
  /** Local date of `archivedAt`, or `null`. */
  archivedOn: string | null;
}

/** One user's data, as of `today`. */
export interface AnalyticsInput {
  /** The user's local today (`localDateAt(now, timeZone)`). */
  today: string;
  timeZone: string;
  weekStart: WeekStart;
  calendar: CalendarSystem;
  /** Non-deleted habits (archived included); records must cover each habit's history. */
  habits: readonly AnalyticsHabitInput[];
  /** Non-deleted goals (archived included). */
  goals: readonly AnalyticsGoalInput[];
  /** Non-deleted tasks (archived and subtasks included). */
  tasks: readonly AnalyticsTaskInput[];
  /** Ended focus segments (completed or abandoned) that may touch the periods. */
  focusSegments: readonly FocusAnalyticsSegment[];
}

/** One period of a granularity, as inclusive local dates. */
export interface MetricPeriod {
  granularity: AnalyticsGranularity;
  start: string;
  end: string;
}

export interface MetricPeriodValue extends MetricPeriod {
  value: AnalyticsValue;
}

export class AnalyticsInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnalyticsInputError';
  }
}

// ── Facts shared by the periods of one computation ─────────────────────────────────────────────

interface HabitPeriodFacts {
  /** Habits tracked on at least one day of the period. */
  active: number;
  /** Per habit that started by the period's counted end: its completion over the period. */
  completions: { unit: 'day' | 'period'; summary: CompletionSummary }[];
}

interface StreakFacts {
  current: { day: number | null; period: number | null };
  longest: { day: number | null; period: number | null };
}

interface DayFact {
  date: string;
  status: string;
  dayUnit: boolean;
}

const lastOf = (period: MetricPeriod, today: string): string =>
  period.end < today ? period.end : today;

/**
 * Per-habit series computed once for all periods of a granularity — one completion pass, one
 * streak pass and one status pass per habit over the whole span — then sliced by period, so a
 * year of daily periods costs about as much as one.
 */
class SharedFacts {
  private readonly completion = new Map<string, Map<string, CompletionSummary>>();
  private readonly streakCache = new Map<
    string,
    Map<string, { current: number; longest: number }>
  >();
  private readonly statusCache = new Map<string, Map<string, DayFact[]>>();

  constructor(
    readonly input: AnalyticsInput,
    private readonly periods: readonly MetricPeriod[],
  ) {}

  private span(granularity: AnalyticsGranularity): { from: string; to: string } {
    const of = this.periods.filter((p) => p.granularity === granularity);
    let from = of[0]!.start;
    let to = lastOf(of[0]!, this.input.today);
    for (const p of of) {
      if (p.start < from) from = p.start;
      const last = lastOf(p, this.input.today);
      if (last > to) to = last;
    }
    return { from, to };
  }

  private metricsInput(habit: AnalyticsHabitInput, range: { from: string; to: string }) {
    return {
      ...habit,
      today: this.input.today,
      range,
      weekStart: this.input.weekStart,
      calendar: this.input.calendar,
    };
  }

  /** The habit's completion of the period starting `start` (whole period, up to today). */
  completionOf(habit: AnalyticsHabitInput, period: MetricPeriod): CompletionSummary | undefined {
    const cacheKey = `${habit.id}|${period.granularity}`;
    let byStart = this.completion.get(cacheKey);
    if (!byStart) {
      byStart = new Map();
      if (habit.startsOn <= this.span(period.granularity).to) {
        const buckets = completionSeries(
          this.metricsInput(habit, this.span(period.granularity)),
          period.granularity,
        );
        for (const b of buckets) byStart.set(b.start, b);
      }
      this.completion.set(cacheKey, byStart);
    }
    return byStart.get(period.start);
  }

  /** Streak lengths after the units attributed on or before `last`. */
  streakAt(habit: AnalyticsHabitInput, granularity: AnalyticsGranularity, last: string) {
    const cacheKey = `${habit.id}|${granularity}`;
    let byDate = this.streakCache.get(cacheKey);
    if (!byDate) {
      const dates = [
        ...new Set(
          this.periods
            .filter((p) => p.granularity === granularity)
            .map((p) => lastOf(p, this.input.today)),
        ),
      ].sort();
      const values = streaksAsOf(
        this.metricsInput(habit, { from: dates[0]!, to: dates.at(-1)! }),
        dates,
      );
      byDate = new Map(dates.map((d, i) => [d, values[i]!]));
      this.streakCache.set(cacheKey, byDate);
    }
    return byDate.get(last)!;
  }

  /** Day statuses of every started habit, by date, over the granularity's span. */
  daysOf(period: MetricPeriod): DayFact[] {
    let byDate = this.statusCache.get(period.granularity);
    if (!byDate) {
      byDate = new Map();
      const range = this.span(period.granularity);
      for (const habit of this.input.habits) {
        if (habit.startsOn > range.to) continue;
        const result = computeStatuses({ ...habit, today: this.input.today, range });
        const dayUnit = habit.habitType !== 'frequency';
        for (const day of result.days) {
          const list = byDate.get(day.date) ?? [];
          list.push({ date: day.date, status: day.status, dayUnit });
          byDate.set(day.date, list);
        }
      }
      this.statusCache.set(period.granularity, byDate);
    }
    const out: DayFact[] = [];
    for (let d = period.start; d <= lastOf(period, this.input.today); d = addDays(d, 1)) {
      out.push(...(byDate.get(d) ?? []));
    }
    return out;
  }
}

class PeriodContext {
  private habitFacts?: HabitPeriodFacts;
  private streakFacts?: StreakFacts;
  private focus?: { seconds: number; sessions: number };

  /** Last counted date: the period's end, or today when the period is still running. */
  readonly last: string;
  readonly input: AnalyticsInput;

  constructor(
    private readonly shared: SharedFacts,
    readonly period: MetricPeriod,
  ) {
    this.input = shared.input;
    this.last = lastOf(period, shared.input.today);
  }

  private started(habit: AnalyticsHabitInput): boolean {
    return habit.startsOn <= this.last;
  }

  habits(): HabitPeriodFacts {
    if (this.habitFacts) return this.habitFacts;
    let active = 0;
    const completions: HabitPeriodFacts['completions'] = [];
    for (const habit of this.input.habits) {
      if (tracked(habit, this.period.start, this.last)) active += 1;
      if (!this.started(habit)) continue;
      const summary = this.shared.completionOf(habit, this.period) ?? {
        completed: 0,
        missed: 0,
        skipped: 0,
        open: 0,
        rate: null,
      };
      completions.push({ unit: habit.habitType === 'frequency' ? 'period' : 'day', summary });
    }
    this.habitFacts = { active, completions };
    return this.habitFacts;
  }

  streaks(): StreakFacts {
    if (this.streakFacts) return this.streakFacts;
    const out: StreakFacts = {
      current: { day: null, period: null },
      longest: { day: null, period: null },
    };
    for (const habit of this.input.habits) {
      if (!this.started(habit)) continue;
      const at = this.shared.streakAt(habit, this.period.granularity, this.last);
      const kind = habit.habitType === 'frequency' ? 'period' : 'day';
      out.longest[kind] = Math.max(out.longest[kind] ?? 0, at.longest);
      if (tracked(habit, this.last, this.last)) {
        out.current[kind] = Math.max(out.current[kind] ?? 0, at.current);
      }
    }
    this.streakFacts = out;
    return out;
  }

  days(): DayFact[] {
    return this.shared.daysOf(this.period);
  }

  focusTotals(): { seconds: number; sessions: number } {
    if (this.focus) return this.focus;
    const { input, period } = this;
    const result = focusAnalytics({
      segments: input.focusSegments,
      from: period.start,
      to: this.last,
      timeZone: input.timeZone,
      weekStart: input.weekStart,
      dailyTargetMinutes: 0,
      today: input.today,
    });
    this.focus = { seconds: result.focusSeconds, sessions: result.completedBlocks };
    return this.focus;
  }

  /** Goals open on `last`: started, not completed, abandoned or archived by then. */
  openGoals(): AnalyticsGoalInput[] {
    const asOf = this.last;
    return this.input.goals.filter(
      (g) =>
        g.startDate <= asOf &&
        g.status !== 'abandoned' &&
        !(g.status === 'completed' && (g.completedOn === null || g.completedOn <= asOf)) &&
        (g.archivedOn === null || g.archivedOn > asOf),
    );
  }

  /** A goal's progress fraction as of `last` (entries dated by then, milestones done by then). */
  goalProgress(goal: AnalyticsGoalInput): { fraction: number | null; reached: boolean } {
    const asOf = this.last;
    const summary = summarizeProgress(
      goal,
      goal.entries.filter((e) => e.date <= asOf),
      goal.milestones.map((m) => ({ done: m.completedOn !== null && m.completedOn <= asOf })),
    );
    return { fraction: summary.fraction, reached: summary.reached };
  }
}

/** The habit is tracked (started, not ended, not archived) on some day of `from`..`to`. */
function tracked(habit: AnalyticsHabitInput, from: string, to: string): boolean {
  if (habit.startsOn > to) return false;
  if (habit.endsOn != null && habit.endsOn < from) return false;
  if (habit.archivedOn != null && habit.archivedOn <= from) return false;
  return true;
}

const sum = (values: readonly number[]): number => values.reduce((a, b) => a + b, 0);
const mean = (values: readonly number[]): number | null =>
  values.length === 0 ? null : sum(values) / values.length;
const ratio = (part: number, whole: number): number | null => (whole === 0 ? null : part / whole);

function onTrack(ctx: PeriodContext, goal: AnalyticsGoalInput): boolean | null {
  if (goal.targetDate === null) return null;
  const progress = ctx.goalProgress(goal);
  if (progress.fraction === null) return null;
  if (progress.reached) return true;
  const asOf = ctx.last;
  if (asOf >= goal.targetDate) return false;
  // Expected share = elapsed days ÷ planned days, both inclusive of the start date.
  const total = daysBetween(goal.startDate, goal.targetDate) + 1;
  const elapsed = daysBetween(goal.startDate, asOf) + 1;
  return progress.fraction * total >= elapsed;
}

function tasksCompletedIn(ctx: PeriodContext): AnalyticsTaskInput[] {
  const { start, end } = ctx.period;
  return ctx.input.tasks.filter(
    (t) =>
      t.status === 'completed' &&
      t.completedOn !== null &&
      t.completedOn >= start &&
      t.completedOn <= end,
  );
}

// ── The registry ───────────────────────────────────────────────────────────────────────────────

interface RegistryEntry {
  id: AnalyticsMetricId;
  version: number;
  unit: AnalyticsValueUnit;
  granularities: readonly AnalyticsGranularity[];
  definition: string;
  compute: (ctx: PeriodContext) => AnalyticsValue;
}

const ALL: readonly AnalyticsGranularity[] = ['day', 'week', 'month'];
const WEEK_MONTH: readonly AnalyticsGranularity[] = ['week', 'month'];

const ENTRIES: readonly RegistryEntry[] = [
  {
    id: 'habits.active',
    version: 1,
    unit: 'count',
    granularities: ALL,
    definition:
      'Habits tracked on at least one day of the period up to today: started on or before the last counted day, not ended before the period, and not archived on or before its first day. A paused habit still counts (it is not archived); deleted habits never count.',
    compute: (ctx) => ctx.habits().active,
  },
  {
    id: 'habits.completed',
    version: 1,
    unit: 'count',
    granularities: ALL,
    definition:
      'Completed occurrences in the period up to today, summed over habits: scheduled days completed (day habits) and completions counted up to each target (frequency habits, attributed to the period’s last covered day), as in computeMetrics (§2–§3).',
    compute: (ctx) => sum(ctx.habits().completions.map((c) => c.summary.completed)),
  },
  {
    id: 'habits.missed',
    version: 1,
    unit: 'count',
    granularities: ALL,
    definition:
      'Missed occurrences in the period up to today, summed over habits: required occurrences not completed once their grace days are over (frequency habits: the shortfall of a missed period). Days still open are not counted.',
    compute: (ctx) => sum(ctx.habits().completions.map((c) => c.summary.missed)),
  },
  {
    id: 'habits.skipped',
    version: 1,
    unit: 'count',
    granularities: ALL,
    definition:
      'Skipped (excused) scheduled days in the period up to today, summed over habits. Paused and unscheduled days are not skips.',
    compute: (ctx) => sum(ctx.habits().completions.map((c) => c.summary.skipped)),
  },
  {
    id: 'habits.completion_rate',
    version: 1,
    unit: 'ratio',
    granularities: ALL,
    definition:
      'Overall habit completion: completed ÷ (completed + missed) occurrences of all habits in the period up to today (pooled, so a habit with more occurrences weighs more); null when nothing was judged. Open, skipped, paused and unscheduled days are left out.',
    compute: (ctx) => {
      const c = ctx.habits().completions;
      const done = sum(c.map((x) => x.summary.completed));
      return ratio(done, done + sum(c.map((x) => x.summary.missed)));
    },
  },
  {
    id: 'habits.consistency',
    version: 1,
    unit: 'ratio',
    granularities: WEEK_MONTH,
    definition:
      'Weekly or monthly consistency: the mean of the per-habit completion rates of the week or month (each habit with at least one judged occurrence weighs the same); null when no habit was judged.',
    compute: (ctx) => {
      const rates = ctx
        .habits()
        .completions.map((c) => c.summary.rate)
        .filter((r): r is number => r !== null);
      return mean(rates);
    },
  },
  {
    id: 'habits.current_streak',
    version: 1,
    unit: 'streak',
    granularities: WEEK_MONTH,
    definition:
      'The longest current streak among habits tracked on the period’s last counted day, counting the units attributed on or before that day as judged today (§2; a unit still open is transparent): day = scheduled days of day habits, period = weeks/months of frequency habits; each null when no habit of that kind counts.',
    compute: (ctx) => ({ ...ctx.streaks().current }),
  },
  {
    id: 'habits.longest_streak',
    version: 1,
    unit: 'streak',
    granularities: WEEK_MONTH,
    definition:
      'The longest streak reached by any habit (archived included) among the units attributed on or before the period’s last counted day, within the five-year streak history (§2); split into day and period units like habits.current_streak.',
    compute: (ctx) => ({ ...ctx.streaks().longest }),
  },
  {
    id: 'habits.weekday_completion',
    version: 1,
    unit: 'by_weekday',
    granularities: WEEK_MONTH,
    definition:
      'Weekday comparison: for each ISO weekday (1 = Monday … 7 = Sunday), the Completed and Missed days of day habits in the period up to today and rate = completed ÷ (completed + missed), null without judged days. Frequency habits are left out (their unit is a period, not a day).',
    compute: (ctx) => {
      const out: Record<string, { completed: number; missed: number; rate: number | null }> = {};
      for (let w = 1; w <= 7; w += 1) out[String(w)] = { completed: 0, missed: 0, rate: null };
      for (const day of ctx.days()) {
        if (!day.dayUnit) continue;
        const bucket = out[String(isoWeekdayOf(parseLocalDate(day.date)))]!;
        if (day.status === 'completed') bucket.completed += 1;
        else if (day.status === 'missed') bucket.missed += 1;
      }
      for (const bucket of Object.values(out)) {
        bucket.rate = ratio(bucket.completed, bucket.completed + bucket.missed);
      }
      return out;
    },
  },
  {
    id: 'habits.heatmap',
    version: 1,
    unit: 'by_date',
    granularities: WEEK_MONTH,
    definition:
      'Heatmap counts: for every date of the period up to today, how many habits have the status Completed on that date (any habit type; a frequency habit counts on the days it was done).',
    compute: (ctx) => {
      const out: Record<string, number> = {};
      for (let d = ctx.period.start; d <= ctx.last; d = addDays(d, 1)) out[d] = 0;
      for (const day of ctx.days()) {
        const count = out[day.date];
        if (day.status === 'completed' && count !== undefined) out[day.date] = count + 1;
      }
      return out;
    },
  },
  {
    id: 'goals.active',
    version: 1,
    unit: 'count',
    granularities: ALL,
    definition:
      'Goals open on the period’s last counted day: started by then, not completed or archived by then, and not abandoned (an abandoned goal never counts, since the day it was abandoned is not stored). Deleted goals never count.',
    compute: (ctx) => ctx.openGoals().length,
  },
  {
    id: 'goals.completed',
    version: 1,
    unit: 'count',
    granularities: ALL,
    definition:
      'Goal completion: goals whose status is completed and whose completion date (local date of completedAt) falls in the period.',
    compute: (ctx) =>
      ctx.input.goals.filter(
        (g) =>
          g.status === 'completed' &&
          g.completedOn !== null &&
          g.completedOn >= ctx.period.start &&
          g.completedOn <= ctx.period.end,
      ).length,
  },
  {
    id: 'goals.progress_average',
    version: 1,
    unit: 'ratio',
    granularities: ALL,
    definition:
      'Mean progress (0..1, as summarizeProgress, ADR-0041) of the open goals that are measured (a target amount, or milestones), as of the period’s last counted day: entries dated on or before it (corrections and voids applied among them) and milestones done by then; null without measured open goals.',
    compute: (ctx) =>
      mean(
        ctx
          .openGoals()
          .map((g) => ctx.goalProgress(g).fraction)
          .filter((f): f is number => f !== null),
      ),
  },
  {
    id: 'goals.on_track',
    version: 1,
    unit: 'count',
    granularities: ALL,
    definition:
      'Open measured goals with a target date that are on track as of the period’s last counted day: reached, or progress ≥ elapsed share of their planned span (days from the start date to that day ÷ days from the start date to the target date, both inclusive). A goal past its target date and not reached is off track.',
    compute: (ctx) => ctx.openGoals().filter((g) => onTrack(ctx, g) === true).length,
  },
  {
    id: 'goals.off_track',
    version: 1,
    unit: 'count',
    granularities: ALL,
    definition:
      'Open measured goals with a target date that are not on track (see goals.on_track). Goals without a target date or without a measure are neither on nor off track.',
    compute: (ctx) => ctx.openGoals().filter((g) => onTrack(ctx, g) === false).length,
  },
  {
    id: 'tasks.completed',
    version: 1,
    unit: 'count',
    granularities: ALL,
    definition:
      'Task completion: tasks and subtasks (archived included, deleted not) whose status is completed and whose completion date (local date of completedAt) falls in the period.',
    compute: (ctx) => tasksCompletedIn(ctx).length,
  },
  {
    id: 'tasks.overdue',
    version: 1,
    unit: 'count',
    granularities: ALL,
    definition:
      'Tasks overdue at the period’s reference date R (the day after the period, or today when that is earlier): due before R, created before R, not completed before R, not cancelled and not archived before R.',
    compute: (ctx) => {
      const next = addDays(ctx.period.end, 1);
      const ref = next < ctx.input.today ? next : ctx.input.today;
      return ctx.input.tasks.filter(
        (t) =>
          t.dueDate !== null &&
          t.dueDate < ref &&
          t.createdOn < ref &&
          t.status !== 'cancelled' &&
          !(t.status === 'completed' && (t.completedOn === null || t.completedOn < ref)) &&
          (t.archivedOn === null || t.archivedOn >= ref),
      ).length;
    },
  },
  {
    id: 'tasks.on_time_rate',
    version: 1,
    unit: 'ratio',
    granularities: ALL,
    definition:
      'Of the tasks completed in the period that have a due date, the share completed on or before it (0..1); null when none.',
    compute: (ctx) => {
      const due = tasksCompletedIn(ctx).filter((t) => t.dueDate !== null);
      return ratio(due.filter((t) => t.completedOn! <= t.dueDate!).length, due.length);
    },
  },
  {
    id: 'focus.time',
    version: 1,
    unit: 'seconds',
    granularities: ALL,
    definition:
      'Focus time: counted seconds of completed focus blocks that fall in the period up to today, spread over local hours as in focusAnalytics (ADR-0050: a block crossing midnight is split between the days). Breaks and abandoned blocks add nothing.',
    compute: (ctx) => ctx.focusTotals().seconds,
  },
  {
    id: 'focus.sessions',
    version: 1,
    unit: 'count',
    granularities: ALL,
    definition:
      'Completed focus blocks that started on a date of the period up to today (ADR-0050 attribution to the start day).',
    compute: (ctx) => ctx.focusTotals().sessions,
  },
];

const FAMILY_OF = (id: AnalyticsMetricId): AnalyticsMetricFamily =>
  id.slice(0, id.indexOf('.')) as AnalyticsMetricFamily;

/** `habits.completion_rate` → `analytics.metrics.habits.completionRate`. */
export function metricLabelKey(id: AnalyticsMetricId): string {
  const [family, name] = id.split('.') as [string, string];
  const camel = name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
  return `analytics.metrics.${family}.${camel}`;
}

/** Every metric's definition, in {@link ANALYTICS_METRIC_IDS} order. */
export const METRIC_REGISTRY: readonly AnalyticsMetricDefinition[] = Object.freeze(
  ENTRIES.map((e) =>
    Object.freeze({
      id: e.id,
      family: FAMILY_OF(e.id),
      version: e.version,
      unit: e.unit,
      granularities: [...e.granularities],
      labelKey: metricLabelKey(e.id),
      definition: e.definition,
    }),
  ),
);

const BY_ID = new Map(ENTRIES.map((e) => [e.id, e]));
if (
  BY_ID.size !== ANALYTICS_METRIC_IDS.length ||
  ENTRIES.some((e, i) => e.id !== ANALYTICS_METRIC_IDS[i])
) {
  throw new Error('METRIC_REGISTRY must list ANALYTICS_METRIC_IDS in order');
}

export function metricDefinition(id: AnalyticsMetricId): AnalyticsMetricDefinition | undefined {
  return METRIC_REGISTRY.find((m) => m.id === id);
}

/**
 * The periods of `granularity` that overlap `from`..`to`, oldest first. Whole periods: the first
 * may start before `from` and the last end after `to`. Weeks start on `weekStart`; months follow
 * `calendar` (Solar Hijri months are 29–31 days).
 */
export function metricPeriods(
  granularity: AnalyticsGranularity,
  from: string,
  to: string,
  options: { weekStart: WeekStart; calendar: CalendarSystem },
): MetricPeriod[] {
  if (!isLocalDate(from) || !isLocalDate(to) || to < from) {
    throw new AnalyticsInputError('from and to must be local dates with from ≤ to');
  }
  assertWeekStart(options.weekStart);
  assertCalendar(options.calendar);
  const out: MetricPeriod[] = [];
  let cursor = from;
  while (cursor <= to) {
    const range =
      granularity === 'day'
        ? { start: cursor, end: cursor }
        : periodContaining(cursor, granularity, options);
    out.push({ granularity, start: range.start, end: range.end });
    if (out.length > ANALYTICS_ENGINE_LIMITS.maxPeriods) {
      throw new AnalyticsInputError('too many periods');
    }
    cursor = addDays(range.end, 1);
  }
  return out;
}

/**
 * The values of metrics `ids` for each of `periods` (every period must start on or before
 * `input.today`, and each id must support the period's granularity). Answers, per id, the periods
 * in the order given. Throws {@link AnalyticsInputError} for a bad input.
 */
export function computeAnalytics(
  input: AnalyticsInput,
  ids: readonly AnalyticsMetricId[],
  periods: readonly MetricPeriod[],
): { id: AnalyticsMetricId; periods: MetricPeriodValue[] }[] {
  if (!isLocalDate(input.today)) throw new AnalyticsInputError('today must be a local date');
  if (!isTimeZone(input.timeZone)) throw new AnalyticsInputError('timeZone must be IANA');
  assertWeekStart(input.weekStart);
  assertCalendar(input.calendar);
  if (periods.length > ANALYTICS_ENGINE_LIMITS.maxPeriods) {
    throw new AnalyticsInputError('too many periods');
  }
  const shared = new SharedFacts(input, periods);
  const contexts = periods.map((period) => {
    if (!isLocalDate(period.start) || !isLocalDate(period.end) || period.end < period.start) {
      throw new AnalyticsInputError('a period must be local dates with start ≤ end');
    }
    if (period.start > input.today) throw new AnalyticsInputError('a period starts after today');
    return new PeriodContext(shared, period);
  });
  return ids.map((id) => {
    const entry = BY_ID.get(id);
    if (!entry) throw new AnalyticsInputError(`unknown metric ${String(id)}`);
    return {
      id,
      periods: contexts.map((ctx) => {
        if (!entry.granularities.includes(ctx.period.granularity)) {
          throw new AnalyticsInputError(`${id} has no ${ctx.period.granularity} values`);
        }
        return { ...ctx.period, value: entry.compute(ctx) };
      }),
    };
  });
}
