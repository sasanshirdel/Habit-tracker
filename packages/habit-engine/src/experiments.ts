/**
 * Improvement experiments (backlog P6-05, ADR-0059): the windows, the measurement, the
 * deterministic evaluation and the small state machine of an experiment. Pure — no I/O, no
 * clock: the user's local today is part of the {@link AnalyticsInput}.
 *
 * Every number comes from the P6-01 metric registry (`computeAnalytics`) over day periods of the
 * window, summed: the same attribution as every other analytics read (a frequency habit's period
 * counts on its last covered day; open, skipped, paused and unscheduled days are not judged).
 * The baseline is the `durationDays` days immediately before the start.
 *
 * The outcome follows only the explicit thresholds of {@link EXPERIMENT_RULES}: too little data in
 * a window that matters → `unclear`; else the success rule met → `helped`, not met → `no_change`.
 * The words describe what was measured ("completion was 80 % during vs 50 % before"); a change
 * during an experiment does not show what caused it.
 *
 * ```
 * planned → running → completed
 * planned | running → cancelled
 * ```
 */
import type {
  AnalyticsMetricId,
  ExperimentDuration,
  ExperimentEvaluation,
  ExperimentMetricId,
  ExperimentPhase,
  ExperimentProgress,
  ExperimentRange,
  ExperimentSide,
  ExperimentStatus,
  ExperimentSubject,
  ExperimentSuccessRule,
  Insight,
} from '@habit/shared-types';
import { EXPERIMENT_DURATIONS } from '@habit/shared-types';
import { AnalyticsInputError, computeAnalytics, type AnalyticsInput } from './analytics.js';
import { addDays, daysBetween, isLocalDate, isoWeekday } from './dates.js';

/** Bumped whenever a rule or threshold below changes (stored with each evaluation). */
export const EXPERIMENT_RULES_VERSION = 1;

/**
 * The smallest sample a window needs before its value counts, per metric:
 * - habit rates: judged occurrences (completed + missed);
 * - `tasks.on_time_rate`: tasks completed in the window that had a due date;
 * - `focus.time`: days counted (a closed window always has all its days).
 * `improve_by` needs it in both windows, `at_least` only in the experiment window.
 */
export const EXPERIMENT_RULES = Object.freeze({
  minSamples: Object.freeze({
    'habits.completion_rate': 5,
    'habits.weekday_completion': 2,
    'tasks.on_time_rate': 3,
    'focus.time': 7,
  } satisfies Record<ExperimentMetricId, number>),
  /** Shares are compared after rounding to this many decimals (so 0.8 ≥ 0.8 holds exactly). */
  shareDecimals: 4,
  /** `improve_by` default when an experiment starts from a task-overload recommendation. */
  taskImproveBy: 0.1,
});

/** The kind of value each metric gives. */
export const EXPERIMENT_METRIC_UNITS: Readonly<Record<ExperimentMetricId, 'ratio' | 'seconds'>> =
  Object.freeze({
    'habits.completion_rate': 'ratio',
    'habits.weekday_completion': 'ratio',
    'tasks.on_time_rate': 'ratio',
    'focus.time': 'seconds',
  });

/** What an experiment measures. */
export interface ExperimentSpec {
  metricId: ExperimentMetricId;
  subject: Pick<ExperimentSubject, 'kind' | 'id' | 'weekday'>;
  successRule: ExperimentSuccessRule;
  startDate: string;
  durationDays: ExperimentDuration;
}

export function isExperimentDuration(n: unknown): n is ExperimentDuration {
  return (EXPERIMENT_DURATIONS as readonly unknown[]).includes(n);
}

/** The baseline (the same number of days just before) and the experiment window. */
export function experimentWindows(
  startDate: string,
  durationDays: number,
): { baseline: ExperimentRange; window: ExperimentRange } {
  if (!isLocalDate(startDate)) throw new AnalyticsInputError('startDate must be a local date');
  if (!isExperimentDuration(durationDays)) {
    throw new AnalyticsInputError('durationDays must be 7, 14, 21 or 28');
  }
  return {
    baseline: { from: addDays(startDate, -durationDays), to: addDays(startDate, -1) },
    window: { from: startDate, to: addDays(startDate, durationDays - 1) },
  };
}

/** The phase shown for a stored state on the user's `today` (see `EXPERIMENT_PHASES`). */
export function experimentPhase(
  status: ExperimentStatus,
  window: ExperimentRange,
  today: string,
): ExperimentPhase {
  if (status === 'completed' || status === 'cancelled') return status;
  if (today < window.from) return 'planned';
  if (today <= window.to) return 'running';
  return 'awaiting_evaluation';
}

const sum = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0);
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);

function dayPeriods(range: ExperimentRange) {
  const out: { granularity: 'day'; start: string; end: string }[] = [];
  for (let d = range.from; d <= range.to; d = addDays(d, 1)) {
    out.push({ granularity: 'day', start: d, end: d });
  }
  return out;
}

/**
 * The metric over `range` (inclusive; days after `input.today` are left out). A habit that is not
 * in the input (deleted) gives no data.
 */
export function measureExperimentWindow(
  input: AnalyticsInput,
  spec: Pick<ExperimentSpec, 'metricId' | 'subject'>,
  range: ExperimentRange,
): ExperimentSide {
  if (!isLocalDate(range.from) || !isLocalDate(range.to) || range.to < range.from) {
    throw new AnalyticsInputError('a window must be local dates with from ≤ to');
  }
  const to = range.to < input.today ? range.to : input.today;
  const counted: ExperimentRange = { from: range.from, to };
  const empty = (counts: Record<string, number>): ExperimentSide => ({
    range,
    value: null,
    sampleSize: 0,
    counts,
  });
  const none = { habits: [], goals: [], tasks: [], focusSegments: [] };
  switch (spec.metricId) {
    case 'habits.completion_rate':
    case 'habits.weekday_completion': {
      const habits =
        spec.subject.kind === 'habit'
          ? input.habits.filter((h) => h.id === spec.subject.id)
          : input.habits;
      if (counted.from > counted.to || habits.length === 0) {
        return empty({ completed: 0, missed: 0 });
      }
      const weekday = spec.metricId === 'habits.weekday_completion' ? spec.subject.weekday : null;
      const periods = dayPeriods(counted).filter(
        (p) => weekday === null || isoWeekday(p.start) === weekday,
      );
      if (periods.length === 0) return empty({ completed: 0, missed: 0 });
      const ids: AnalyticsMetricId[] = ['habits.completed', 'habits.missed'];
      const [completed, missed] = computeAnalytics({ ...input, ...none, habits }, ids, periods);
      const c = sum(completed!.periods.map((p) => num(p.value)));
      const m = sum(missed!.periods.map((p) => num(p.value)));
      return {
        range,
        value: c + m === 0 ? null : c / (c + m),
        sampleSize: c + m,
        counts: { completed: c, missed: m },
      };
    }
    case 'tasks.on_time_rate': {
      // The registry's `tasks.on_time_rate` definition over the whole window at once: tasks
      // completed in the window that have a due date, and the share done on or before it.
      if (counted.from > counted.to) return empty({ onTime: 0, due: 0 });
      const due = input.tasks.filter(
        (t) =>
          t.status === 'completed' &&
          t.completedOn !== null &&
          t.completedOn >= counted.from &&
          t.completedOn <= counted.to &&
          t.dueDate !== null,
      );
      const onTime = due.filter((t) => t.completedOn! <= t.dueDate!).length;
      return {
        range,
        value: due.length === 0 ? null : onTime / due.length,
        sampleSize: due.length,
        counts: { onTime, due: due.length },
      };
    }
    case 'focus.time': {
      if (counted.from > counted.to) return empty({ seconds: 0, days: 0 });
      const periods = dayPeriods(counted);
      const [time] = computeAnalytics(
        { ...input, ...none, focusSegments: input.focusSegments },
        ['focus.time'],
        periods,
      );
      const seconds = sum(time!.periods.map((p) => num(p.value)));
      return {
        range,
        value: Math.round(seconds / periods.length),
        sampleSize: periods.length,
        counts: { seconds, days: periods.length },
      };
    }
  }
}

const round = (metricId: ExperimentMetricId, v: number): number => {
  if (EXPERIMENT_METRIC_UNITS[metricId] === 'seconds') return Math.round(v);
  const f = 10 ** EXPERIMENT_RULES.shareDecimals;
  return Math.round(v * f) / f;
};

/**
 * Evaluates a closed experiment (its window ended before `input.today`). Deterministic: the same
 * input and spec always give the same evaluation.
 */
export function evaluateExperiment(
  input: AnalyticsInput,
  spec: ExperimentSpec,
): ExperimentEvaluation {
  const { baseline: baseRange, window } = experimentWindows(spec.startDate, spec.durationDays);
  if (!isLocalDate(input.today)) throw new AnalyticsInputError('today must be a local date');
  if (window.to >= input.today) throw new AnalyticsInputError('the window has not closed yet');
  const baseline = measureExperimentWindow(input, spec, baseRange);
  const result = measureExperimentWindow(input, spec, window);
  const minSamples = EXPERIMENT_RULES.minSamples[spec.metricId];
  const ratio = EXPERIMENT_METRIC_UNITS[spec.metricId] === 'ratio';
  const delta =
    baseline.value === null || result.value === null
      ? null
      : round(spec.metricId, result.value - baseline.value);
  const needsBaseline = spec.successRule.kind === 'improve_by';
  const baselineOk = baseline.value !== null && baseline.sampleSize >= minSamples;
  let target: number | null = null;
  if (spec.successRule.kind === 'at_least') target = spec.successRule.value;
  else if (baseline.value !== null) {
    const raised = baseline.value + spec.successRule.value;
    target = round(spec.metricId, ratio ? Math.min(1, raised) : raised);
  }
  const base = {
    baseline,
    result,
    target,
    delta,
    minSamples,
    rulesVersion: EXPERIMENT_RULES_VERSION,
  };
  if (result.value === null || result.sampleSize < minSamples) {
    return { ...base, outcome: 'unclear', unclearReason: 'result_insufficient' };
  }
  if (needsBaseline && !baselineOk) {
    return { ...base, outcome: 'unclear', unclearReason: 'baseline_insufficient' };
  }
  const met = round(spec.metricId, result.value) >= round(spec.metricId, target!);
  return { ...base, outcome: met ? 'helped' : 'no_change', unclearReason: null };
}

/** A running experiment's day and value so far (provisional), or `null` outside the window. */
export function experimentProgress(
  input: AnalyticsInput,
  spec: ExperimentSpec,
): ExperimentProgress | null {
  const { window } = experimentWindows(spec.startDate, spec.durationDays);
  if (input.today < window.from || input.today > window.to) return null;
  return {
    day: daysBetween(window.from, input.today) + 1,
    of: spec.durationDays,
    soFar: measureExperimentWindow(input, spec, { from: window.from, to: input.today }),
  };
}

// ── state machine ────────────────────────────────────────────────────────────────────────────

/** Who moves an experiment: the user (create, cancel) or the system (start, evaluation). */
export type ExperimentActor = 'user' | 'system';

export const EXPERIMENT_TRANSITIONS: Readonly<
  Record<ExperimentStatus, readonly { to: ExperimentStatus; actors: readonly ExperimentActor[] }[]>
> = Object.freeze({
  planned: [
    { to: 'running', actors: ['system'] },
    { to: 'completed', actors: ['system'] },
    { to: 'cancelled', actors: ['user'] },
  ],
  running: [
    { to: 'completed', actors: ['system'] },
    { to: 'cancelled', actors: ['user'] },
  ],
  completed: [],
  cancelled: [],
});

/** True when `actor` may move an experiment from `from` to `to`. */
export function canTransitionExperiment(
  from: ExperimentStatus,
  to: ExperimentStatus,
  actor: ExperimentActor,
): boolean {
  return EXPERIMENT_TRANSITIONS[from].some((e) => e.to === to && e.actors.includes(actor));
}

/**
 * The system's moves for the user's experiments on `today`: planned ones whose start has come
 * start; planned or running ones whose window has closed are evaluated (a planned one is never
 * left behind when the job missed its start). Idempotent: rows already moved are not answered.
 */
export function planExperimentAdvance(
  rows: readonly { id: string; status: ExperimentStatus; window: ExperimentRange }[],
  today: string,
): { start: string[]; evaluate: string[] } {
  const start: string[] = [];
  const evaluate: string[] = [];
  for (const row of rows) {
    if (row.status !== 'planned' && row.status !== 'running') continue;
    const phase = experimentPhase(row.status, row.window, today);
    if (phase === 'awaiting_evaluation') evaluate.push(row.id);
    else if (phase === 'running' && row.status === 'planned') start.push(row.id);
  }
  return { start, evaluate };
}

// ── from a recommendation ────────────────────────────────────────────────────────────────────

/**
 * What an experiment started from an insight follows, by the insight's own success measure:
 * a habit's completion (or one weekday of it) at least the measure's target share, overall
 * completion at least the target, or (task overload) the on-time share of completed tasks up by
 * {@link EXPERIMENT_RULES.taskImproveBy}. The duration is the measure's follow-up weeks (≤ 4).
 */
export function experimentPlanFromInsight(insight: Insight): {
  metricId: ExperimentMetricId;
  subject: Pick<ExperimentSubject, 'kind' | 'id' | 'weekday'>;
  successRule: ExperimentSuccessRule;
  durationDays: ExperimentDuration;
} {
  const p = insight.successMeasure.params;
  const weeks = Math.min(4, Math.max(1, Math.round(num(p.weeks) || 4)));
  const durationDays = (weeks * 7) as ExperimentDuration;
  const share = Math.min(1, Math.max(0, num(p.targetShare)));
  switch (insight.type) {
    case 'missed_weekday':
      return {
        metricId: 'habits.weekday_completion',
        subject: { kind: 'habit', id: insight.subject.id, weekday: num(p.weekday) || 1 },
        successRule: { kind: 'at_least', value: share },
        durationDays,
      };
    case 'high_completion':
    case 'low_completion':
      return {
        metricId: 'habits.completion_rate',
        subject: { kind: 'habit', id: insight.subject.id, weekday: null },
        successRule: { kind: 'at_least', value: share },
        durationDays,
      };
    case 'completion_trend_up':
    case 'completion_trend_down':
      return {
        metricId: 'habits.completion_rate',
        subject: { kind: 'habits', id: null, weekday: null },
        successRule: { kind: 'at_least', value: share },
        durationDays,
      };
    case 'task_overload':
      return {
        metricId: 'tasks.on_time_rate',
        subject: { kind: 'tasks', id: null, weekday: null },
        successRule: { kind: 'improve_by', value: EXPERIMENT_RULES.taskImproveBy },
        durationDays,
      };
  }
}
