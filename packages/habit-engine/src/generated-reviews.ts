/**
 * Generated weekly and monthly reviews (backlog P6-06, ADR-0060): a structured review of one
 * closed period — achievements, consistency, challenges, goal progress and at most three next
 * actions — built from deterministic data only. No AI or language model: every number comes from
 * the metric registry (`computeAnalytics`, ADR-0055) or the goal/task facts the registry reads,
 * and the next actions follow the insight detectors (`detectInsights`, ADR-0057) and fixed filler
 * rules. Pure and deterministic: no I/O, no clock — the same input always gives the same payload.
 *
 * The review is computed as of the day after the period ends (`asOf`), so the whole period is
 * counted. Weeks start on the user's week start; months follow the user's calendar (Gregorian or
 * Solar Hijri, via `periodContaining`). The payload holds ids and numbers only; the reader adds
 * names.
 */
import type {
  AnalyticsMetricId,
  GeneratedReviewAction,
  GeneratedReviewGoalLine,
  GeneratedReviewHabitLine,
  GeneratedReviewKind,
  GeneratedReviewPayload,
  GeneratedReviewRange,
  GeneratedReviewStreakLine,
  GeneratedReviewWeekdayLine,
  Insight,
} from '@habit/shared-types';
import { GENERATED_REVIEW_LIMITS } from '@habit/shared-types';
import type { CalendarSystem, WeekStart } from '@habit/localization';
import {
  AnalyticsInputError,
  computeAnalytics,
  type AnalyticsGoalInput,
  type AnalyticsHabitInput,
  type AnalyticsInput,
  type MetricPeriod,
} from './analytics.js';
import { addDays, daysBetween, isLocalDate } from './dates.js';
import { summarizeProgress } from './goal-progress.js';
import { detectInsights } from './insights.js';
import { periodContaining } from './periods.js';

/** Bumped whenever a rule or threshold below changes (stored as `rules_version`). */
export const GENERATED_REVIEW_RULES_VERSION = 1;

/** Every threshold of the review rules (ADR-0060). */
export const GENERATED_REVIEW_RULES = Object.freeze({
  /** A habit with completion ≥ this is an achievement. */
  highCompletion: 0.8,
  /** A habit with completion ≤ this is a challenge. */
  lowCompletion: 0.4,
  /** Current streaks counted as achievements: day habits in days, frequency habits in periods. */
  minStreakDays: 3,
  minStreakPeriods: 2,
  /** A weekday whose rate is at least this much below the other weekdays' rate is a challenge. */
  weekdayGap: 0.3,
  /** Insight type → next action, in this order of preference. */
  insightActions: Object.freeze([
    ['low_completion', 'review_habit'],
    ['missed_weekday', 'plan_weekday'],
    ['completion_trend_down', 'review_habits'],
    ['task_overload', 'review_tasks'],
  ] as const),
});

export interface GeneratedReviewOptions {
  weekStart: WeekStart;
  calendar: CalendarSystem;
}

const GRANULARITY = { weekly: 'week', monthly: 'month' } as const;

/** The week (from `weekStart`) or month (of `calendar`) containing `date`. */
export function generatedReviewPeriod(
  date: string,
  kind: GeneratedReviewKind,
  options: GeneratedReviewOptions,
): GeneratedReviewRange {
  if (kind !== 'weekly' && kind !== 'monthly') {
    throw new AnalyticsInputError('kind must be weekly or monthly');
  }
  return periodContaining(date, GRANULARITY[kind], options);
}

/**
 * The closed periods of `kind` that are due as of `today` (the user's local date), newest last:
 * every period that ended before `today`, at most `max`, none ending before `notBefore` (the
 * account's first local day) and none starting on or before `after` (the end of the latest stored
 * period of this kind, so a change of week start or calendar never overlaps a stored review).
 * The caller decides whether today's 00:30 has passed (`zonedInstant`) before calling.
 */
export function dueGeneratedReviewPeriods(
  kind: GeneratedReviewKind,
  today: string,
  options: GeneratedReviewOptions & { max: number; notBefore: string; after: string | null },
): GeneratedReviewRange[] {
  if (!isLocalDate(today) || !isLocalDate(options.notBefore)) {
    throw new AnalyticsInputError('today and notBefore must be local dates');
  }
  const out: GeneratedReviewRange[] = [];
  let cursor = addDays(generatedReviewPeriod(today, kind, options).start, -1);
  while (out.length < options.max) {
    const period = generatedReviewPeriod(cursor, kind, options);
    if (period.end < options.notBefore) break;
    if (options.after !== null && period.start <= options.after) break;
    out.unshift(period);
    cursor = addDays(period.start, -1);
  }
  return out;
}

const round = (value: number): number => Math.round(value * 10_000) / 10_000;
const roundOrNull = (value: number | null): number | null => (value === null ? null : round(value));
const byId =
  <T>(key: (x: T) => string) =>
  (a: T, b: T) =>
    key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0;
const asNumber = (value: unknown): number => (typeof value === 'number' ? value : 0);
const asRatio = (value: unknown): number | null => (typeof value === 'number' ? value : null);

const OVERALL_IDS: readonly AnalyticsMetricId[] = [
  'habits.completed',
  'habits.missed',
  'habits.skipped',
  'habits.completion_rate',
  'habits.consistency',
  'habits.weekday_completion',
  'focus.time',
  'focus.sessions',
];

const HABIT_IDS: readonly AnalyticsMetricId[] = [
  'habits.completed',
  'habits.missed',
  'habits.current_streak',
];

function valuesOf(
  input: AnalyticsInput,
  ids: readonly AnalyticsMetricId[],
  periods: readonly MetricPeriod[],
): Map<AnalyticsMetricId, unknown[]> {
  return new Map(
    computeAnalytics(input, ids, periods).map((s) => [s.id, s.periods.map((p) => p.value)]),
  );
}

function goalLine(goal: AnalyticsGoalInput, asOfLast: string): GeneratedReviewGoalLine {
  const summary = summarizeProgress(
    goal,
    goal.entries.filter((e) => e.date <= asOfLast),
    goal.milestones.map((m) => ({ done: m.completedOn !== null && m.completedOn <= asOfLast })),
  );
  let status: GeneratedReviewGoalLine['status'] = 'no_target';
  // The registry's `goals.on_track` rule (ADR-0055): expected share = elapsed ÷ planned days.
  if (goal.targetDate !== null && summary.fraction !== null) {
    if (summary.reached) status = 'on_track';
    else if (asOfLast >= goal.targetDate) status = 'off_track';
    else {
      const total = daysBetween(goal.startDate, goal.targetDate) + 1;
      const elapsed = daysBetween(goal.startDate, asOfLast) + 1;
      status = summary.fraction * total >= elapsed ? 'on_track' : 'off_track';
    }
  }
  return {
    goalId: goal.id,
    progress: roundOrNull(summary.fraction),
    status,
    targetDate: goal.targetDate,
  };
}

/** Goals open on `last`: started, not completed, abandoned or archived by then (registry rule). */
function openGoals(input: AnalyticsInput, last: string): AnalyticsGoalInput[] {
  return input.goals.filter(
    (g) =>
      g.startDate <= last &&
      g.status !== 'abandoned' &&
      !(g.status === 'completed' && (g.completedOn === null || g.completedOn <= last)) &&
      (g.archivedOn === null || g.archivedOn > last),
  );
}

/**
 * The review of `period` (a whole week or month of `kind`), as of the day after it ends.
 * `input.today` is ignored and replaced by that day; the caller loads data through at least it
 * (and back far enough for the insight detectors and the previous period).
 * Throws {@link AnalyticsInputError} for a bad input.
 */
export function buildGeneratedReview(
  input: AnalyticsInput,
  kind: GeneratedReviewKind,
  period: GeneratedReviewRange,
): GeneratedReviewPayload {
  const rules = GENERATED_REVIEW_RULES;
  const limits = GENERATED_REVIEW_LIMITS;
  const own = generatedReviewPeriod(period.start, kind, input);
  if (own.start !== period.start || own.end !== period.end) {
    throw new AnalyticsInputError('period must be a whole week or month of the user settings');
  }
  const asOf = addDays(period.end, 1);
  const at: AnalyticsInput = { ...input, today: asOf };
  const granularity = GRANULARITY[kind];
  const previous = generatedReviewPeriod(addDays(period.start, -1), kind, input);
  const periods: MetricPeriod[] = [
    { granularity, ...period },
    { granularity, ...previous },
  ];

  // ── consistency (registry values of this and the previous period) ──────────────────────────
  const overall = valuesOf(at, OVERALL_IDS, periods);
  const v = (id: AnalyticsMetricId, i: number) => overall.get(id)![i];
  const completionRate = roundOrNull(asRatio(v('habits.completion_rate', 0)));
  const previousCompletionRate = roundOrNull(asRatio(v('habits.completion_rate', 1)));
  const byWeekday = v('habits.weekday_completion', 0) as Record<
    string,
    { completed: number; missed: number; rate: number | null }
  >;
  const weekdays: GeneratedReviewWeekdayLine[] = [];
  for (let w = 1; w <= 7; w += 1) {
    const b = byWeekday[String(w)]!;
    weekdays.push({
      weekday: w,
      completed: b.completed,
      missed: b.missed,
      rate: roundOrNull(b.rate),
    });
  }

  // ── per habit ───────────────────────────────────────────────────────────────────────────────
  const habitLines: GeneratedReviewHabitLine[] = [];
  const streaks: GeneratedReviewStreakLine[] = [];
  const started = [...at.habits]
    .filter((h: AnalyticsHabitInput) => h.startsOn <= period.end)
    .sort(byId((h) => h.id));
  for (const habit of started) {
    const one = valuesOf(
      { ...at, habits: [habit], goals: [], tasks: [], focusSegments: [] },
      HABIT_IDS,
      [periods[0]!],
    );
    const completed = asNumber(one.get('habits.completed')![0]);
    const missed = asNumber(one.get('habits.missed')![0]);
    if (completed + missed > 0) {
      habitLines.push({
        habitId: habit.id,
        completed,
        missed,
        rate: round(completed / (completed + missed)),
      });
    }
    const streak = one.get('habits.current_streak')![0] as {
      day: number | null;
      period: number | null;
    };
    const unit = habit.habitType === 'frequency' ? 'period' : 'day';
    const length = (unit === 'day' ? streak.day : streak.period) ?? 0;
    if (length >= (unit === 'day' ? rules.minStreakDays : rules.minStreakPeriods)) {
      streaks.push({ habitId: habit.id, unit, length });
    }
  }
  const high = habitLines
    .filter((h) => h.rate >= rules.highCompletion)
    .sort(
      (a, b) =>
        b.rate - a.rate ||
        b.completed - a.completed ||
        byId<GeneratedReviewHabitLine>((x) => x.habitId)(a, b),
    );
  const low = habitLines
    .filter((h) => h.rate <= rules.lowCompletion)
    .sort(
      (a, b) =>
        a.rate - b.rate ||
        b.missed - a.missed ||
        byId<GeneratedReviewHabitLine>((x) => x.habitId)(a, b),
    );
  streaks.sort(
    (a, b) => b.length - a.length || byId<GeneratedReviewStreakLine>((x) => x.habitId)(a, b),
  );

  // ── goals ───────────────────────────────────────────────────────────────────────────────────
  const goalsCompleted = at.goals
    .filter(
      (g) =>
        g.status === 'completed' &&
        g.completedOn !== null &&
        g.completedOn >= period.start &&
        g.completedOn <= period.end,
    )
    .map((g) => ({ goalId: g.id, completedOn: g.completedOn! }))
    .sort(
      (a, b) =>
        (a.completedOn < b.completedOn ? -1 : a.completedOn > b.completedOn ? 1 : 0) ||
        byId<{ goalId: string }>((x) => x.goalId)(a, b),
    );
  const milestones = at.goals
    .map((g) => ({
      goalId: g.id,
      count: g.milestones.filter(
        (m) =>
          m.completedOn !== null && m.completedOn >= period.start && m.completedOn <= period.end,
      ).length,
    }))
    .filter((m) => m.count > 0)
    .sort((a, b) => b.count - a.count || byId<{ goalId: string }>((x) => x.goalId)(a, b));
  const goals = openGoals(at, period.end)
    .map((g) => goalLine(g, period.end))
    .sort(byId((g) => g.goalId));
  const offTrack = goals
    .filter((g) => g.status === 'off_track')
    .sort(
      (a, b) =>
        (a.progress ?? 0) - (b.progress ?? 0) ||
        byId<GeneratedReviewGoalLine>((x) => x.goalId)(a, b),
    );

  // ── tasks ───────────────────────────────────────────────────────────────────────────────────
  const completedTasks = at.tasks
    .filter(
      (t) =>
        t.status === 'completed' &&
        t.completedOn !== null &&
        t.completedOn >= period.start &&
        t.completedOn <= period.end,
    )
    .sort(
      (a, b) =>
        (a.completedOn! < b.completedOn! ? -1 : a.completedOn! > b.completedOn! ? 1 : 0) ||
        byId<{ id: string }>((x) => x.id)(a, b),
    );
  // The registry's `tasks.overdue` rule at R = asOf.
  const overdue = at.tasks
    .filter(
      (t) =>
        t.dueDate !== null &&
        t.dueDate < asOf &&
        t.createdOn < asOf &&
        t.status !== 'cancelled' &&
        !(t.status === 'completed' && (t.completedOn === null || t.completedOn < asOf)) &&
        (t.archivedOn === null || t.archivedOn >= asOf),
    )
    .sort(
      (a, b) =>
        (a.dueDate! < b.dueDate! ? -1 : a.dueDate! > b.dueDate! ? 1 : 0) ||
        byId<{ id: string }>((x) => x.id)(a, b),
    );

  // ── weak weekday (period's weekday table, pooled others) ────────────────────────────────────
  let weakWeekday: GeneratedReviewPayload['challenges']['weakWeekday'] = null;
  for (const line of weekdays) {
    const judged = line.completed + line.missed;
    if (judged === 0 || line.missed === 0) continue;
    const others = weekdays.filter((w) => w.weekday !== line.weekday);
    const oc = others.reduce((s, w) => s + w.completed, 0);
    const oj = others.reduce((s, w) => s + w.completed + w.missed, 0);
    if (oj === 0) continue;
    const rate = line.completed / judged;
    const otherRate = oc / oj;
    const gap = round(otherRate - rate);
    if (gap + 1e-9 < rules.weekdayGap) continue;
    if (weakWeekday === null || gap > weakWeekday.gap) {
      weakWeekday = { weekday: line.weekday, rate: round(rate), otherRate: round(otherRate), gap };
    }
  }

  // ── next actions: insights first, then fillers; deduplicated, at most three ─────────────────
  const actions: GeneratedReviewAction[] = [];
  const seen = new Set<string>();
  const push = (a: GeneratedReviewAction) => {
    const key = `${a.type}|${a.habitId ?? '-'}|${a.goalId ?? '-'}`;
    if (seen.has(key) || actions.length >= limits.nextActionsMax) return;
    seen.add(key);
    actions.push(a);
  };
  const insights: Insight[] = at.habits.length + at.tasks.length === 0 ? [] : detectInsights(at);
  for (const [type, action] of rules.insightActions) {
    for (const insight of insights.filter((i) => i.type === type)) {
      const habitId = insight.subject.kind === 'habit' ? insight.subject.id : null;
      const weekday =
        type === 'missed_weekday' && typeof insight.action.params.weekday === 'number'
          ? insight.action.params.weekday
          : null;
      push({ type: action, source: 'insight', habitId, goalId: null, weekday });
    }
  }
  if (overdue.length > 0) {
    push({
      type: 'finish_overdue_tasks',
      source: 'rule',
      habitId: null,
      goalId: null,
      weekday: null,
    });
  }
  if (offTrack[0]) {
    push({
      type: 'review_goal',
      source: 'rule',
      habitId: null,
      goalId: offTrack[0].goalId,
      weekday: null,
    });
  }
  if (low[0]) {
    push({
      type: 'review_habit',
      source: 'rule',
      habitId: low[0].habitId,
      goalId: null,
      weekday: null,
    });
  }

  const completed = asNumber(v('habits.completed', 0));
  const missed = asNumber(v('habits.missed', 0));
  const skipped = asNumber(v('habits.skipped', 0));
  const focusSeconds = asNumber(v('focus.time', 0));
  const empty =
    completed + missed + skipped === 0 &&
    goals.length === 0 &&
    goalsCompleted.length === 0 &&
    milestones.length === 0 &&
    completedTasks.length === 0 &&
    overdue.length === 0 &&
    focusSeconds === 0;

  return {
    rulesVersion: GENERATED_REVIEW_RULES_VERSION,
    kind,
    period: { start: period.start, end: period.end },
    previous,
    asOf,
    empty,
    achievements: {
      habits: high.slice(0, limits.itemsMax),
      goalsCompleted: goalsCompleted.slice(0, limits.itemsMax),
      milestones: milestones.slice(0, limits.itemsMax),
      tasksCompleted: completedTasks.length,
      taskIds: completedTasks.slice(0, limits.itemsMax).map((t) => t.id),
      focusSeconds,
      focusSessions: asNumber(v('focus.sessions', 0)),
      streaks: streaks.slice(0, limits.itemsMax),
    },
    consistency: {
      completed,
      missed,
      skipped,
      completionRate,
      consistency: roundOrNull(asRatio(v('habits.consistency', 0))),
      previousCompletionRate,
      previousConsistency: roundOrNull(asRatio(v('habits.consistency', 1))),
      change:
        completionRate === null || previousCompletionRate === null
          ? null
          : round(completionRate - previousCompletionRate),
      weekdays,
    },
    challenges: {
      habits: low.slice(0, limits.itemsMax),
      overdueTasks: overdue.length,
      overdueTaskIds: overdue.slice(0, limits.itemsMax).map((t) => t.id),
      offTrackGoals: offTrack.slice(0, limits.itemsMax),
      weakWeekday,
    },
    goals: goals.slice(0, limits.itemsMax),
    nextActions: actions,
  };
}
