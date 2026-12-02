import { describe, expect, it } from 'vitest';
import type { HabitScheduleRule, Insight, InsightType } from '@habit/shared-types';
import { EXPERIMENT_STATUSES } from '@habit/shared-types';
import {
  computeAnalytics,
  type AnalyticsHabitInput,
  type AnalyticsInput,
  type AnalyticsTaskInput,
} from './analytics.js';
import { addDays, isoWeekday } from './dates.js';
import {
  canTransitionExperiment,
  evaluateExperiment,
  EXPERIMENT_RULES,
  EXPERIMENT_RULES_VERSION,
  EXPERIMENT_TRANSITIONS,
  experimentPhase,
  experimentPlanFromInsight,
  experimentProgress,
  experimentWindows,
  measureExperimentWindow,
  planExperimentAdvance,
  type ExperimentSpec,
} from './experiments.js';
import type { FocusAnalyticsSegment } from './focus-analytics.js';

// Backlog P6-05 (ADR-0059): golden cases in a Tehran account (Solar Hijri months, weeks from
// Saturday). Today is Wednesday 2026-03-18 (27 Esfand 1404). The main experiment runs two whole
// Saturday–Friday weeks, 2026-02-28 … 2026-03-13; its baseline is 2026-02-14 … 2026-02-27.

const TODAY = '2026-03-18';
const START = '2026-02-28';

function dates(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

function habit(
  id: string,
  startsOn: string,
  done: readonly string[],
  schedule: HabitScheduleRule = { kind: 'daily' },
  extra: Partial<AnalyticsHabitInput> = {},
): AnalyticsHabitInput {
  return {
    id,
    habitType: schedule.kind === 'times_per_period' ? 'frequency' : 'binary',
    startsOn,
    endsOn: null,
    archivedOn: null,
    versions: [
      {
        id: `${id}-v1`,
        effectiveFrom: startsOn,
        effectiveTo: null,
        schedule,
        target: null,
        graceDays: 0,
        weekStart: 'saturday',
        calendar: 'solar_hijri',
      },
    ],
    pauses: [],
    records: done.map((localDate) => ({ localDate, value: 1, skipped: false })),
    ...extra,
  };
}

function input(parts: Partial<AnalyticsInput> = {}): AnalyticsInput {
  return {
    today: TODAY,
    timeZone: 'Asia/Tehran',
    weekStart: 'saturday',
    calendar: 'solar_hijri',
    habits: [],
    goals: [],
    tasks: [],
    focusSegments: [],
    ...parts,
  };
}

const spec = (over: Partial<ExperimentSpec> = {}): ExperimentSpec => ({
  metricId: 'habits.completion_rate',
  subject: { kind: 'habit', id: 'h1', weekday: null },
  successRule: { kind: 'at_least', value: 0.8 },
  startDate: START,
  durationDays: 14,
  ...over,
});

/** The first `n` dates of a range. */
const first = (from: string, to: string, n: number) => dates(from, to).slice(0, n);
const BASE = { from: '2026-02-14', to: '2026-02-27' };
const WIN = { from: '2026-02-28', to: '2026-03-13' };

describe('experiment windows', () => {
  it('the baseline is the same number of days immediately before the start', () => {
    expect(experimentWindows(START, 14)).toEqual({ baseline: BASE, window: WIN });
    expect(experimentWindows('2026-03-01', 7)).toEqual({
      baseline: { from: '2026-02-22', to: '2026-02-28' },
      window: { from: '2026-03-01', to: '2026-03-07' },
    });
    // Across the Solar Hijri new year (1 Farvardin 1405 = 2026-03-21): plain day arithmetic.
    expect(experimentWindows('2026-03-15', 28).window).toEqual({
      from: '2026-03-15',
      to: '2026-04-11',
    });
  });

  it('refuses a duration other than 7, 14, 21 or 28 days and a bad date', () => {
    expect(() => experimentWindows(START, 10)).toThrow(/durationDays/);
    expect(() => experimentWindows('2026-02-30', 7)).toThrow(/startDate/);
  });

  it('phase follows the stored state and today (boundaries inclusive)', () => {
    expect(experimentPhase('planned', WIN, '2026-02-27')).toBe('planned');
    expect(experimentPhase('planned', WIN, '2026-02-28')).toBe('running');
    expect(experimentPhase('running', WIN, '2026-03-13')).toBe('running');
    expect(experimentPhase('running', WIN, '2026-03-14')).toBe('awaiting_evaluation');
    expect(experimentPhase('completed', WIN, '2026-03-01')).toBe('completed');
    expect(experimentPhase('cancelled', WIN, '2026-03-20')).toBe('cancelled');
  });
});

describe('evaluateExperiment — habits', () => {
  it('helped: 12 of 14 during vs 7 of 14 before, rule at least 80 %', () => {
    const h = habit('h1', '2026-01-01', [
      ...first(BASE.from, BASE.to, 7),
      ...first(WIN.from, WIN.to, 12),
    ]);
    const e = evaluateExperiment(input({ habits: [h] }), spec());
    expect(e.baseline).toEqual({
      range: BASE,
      value: 0.5,
      sampleSize: 14,
      counts: { completed: 7, missed: 7 },
    });
    expect(e.result.value).toBeCloseTo(12 / 14, 10);
    expect(e.result.sampleSize).toBe(14);
    expect(e.delta).toBe(0.3571);
    expect(e.target).toBe(0.8);
    expect(e.outcome).toBe('helped');
    expect(e.unclearReason).toBeNull();
    expect(e.rulesVersion).toBe(EXPERIMENT_RULES_VERSION);
    expect(e.minSamples).toBe(EXPERIMENT_RULES.minSamples['habits.completion_rate']);
  });

  it('no_change: enough data, rule not met', () => {
    const h = habit('h1', '2026-01-01', [
      ...first(BASE.from, BASE.to, 7),
      ...first(WIN.from, WIN.to, 11),
    ]);
    const e = evaluateExperiment(input({ habits: [h] }), spec());
    expect(e.result.value).toBeCloseTo(11 / 14, 10);
    expect(e.outcome).toBe('no_change');
  });

  it('exactly at the threshold counts as met (at_least and improve_by)', () => {
    const at = habit('h1', '2026-01-01', first(WIN.from, WIN.to, 7));
    expect(
      evaluateExperiment(
        input({ habits: [at] }),
        spec({ successRule: { kind: 'at_least', value: 0.5 } }),
      ).outcome,
    ).toBe('helped');
    // 28 days: baseline 14/28 = 0.5, result 21/28 = 0.75 = 0.5 + 0.25.
    const s = spec({
      durationDays: 28,
      startDate: '2026-02-14',
      successRule: { kind: 'improve_by', value: 0.25 },
    });
    const w = experimentWindows('2026-02-14', 28);
    const by = habit('h1', '2025-12-01', [
      ...first(w.baseline.from, w.baseline.to, 14),
      ...first(w.window.from, w.window.to, 21),
    ]);
    const e = evaluateExperiment(input({ habits: [by] }), s);
    expect(e.target).toBe(0.75);
    expect(e.outcome).toBe('helped');
    const short = habit('h1', '2025-12-01', [
      ...first(w.baseline.from, w.baseline.to, 14),
      ...first(w.window.from, w.window.to, 20),
    ]);
    expect(evaluateExperiment(input({ habits: [short] }), s).outcome).toBe('no_change');
  });

  it('rounds shares before comparing (0.1 + 0.2 style sums are not a miss)', () => {
    // Baseline 3/10-ish share plus 0.2 equals the result exactly after rounding.
    const s = spec({
      durationDays: 7,
      startDate: '2026-03-07',
      successRule: { kind: 'improve_by', value: 0.2857 },
    });
    const w = experimentWindows('2026-03-07', 7);
    const h = habit('h1', '2026-01-01', [
      ...first(w.baseline.from, w.baseline.to, 2),
      ...first(w.window.from, w.window.to, 4),
    ]);
    const e = evaluateExperiment(input({ habits: [h] }), s);
    expect(e.target).toBe(0.5714);
    expect(e.outcome).toBe('helped');
  });

  it('a share target is capped at 100 %', () => {
    const h = habit('h1', '2026-01-01', [...dates(BASE.from, BASE.to), ...dates(WIN.from, WIN.to)]);
    const e = evaluateExperiment(
      input({ habits: [h] }),
      spec({ successRule: { kind: 'improve_by', value: 0.1 } }),
    );
    expect(e.target).toBe(1);
    expect(e.outcome).toBe('helped');
  });

  it('a pause inside the window is not data: too few judged days → unclear', () => {
    const h = habit(
      'h1',
      '2026-01-01',
      [...first(BASE.from, BASE.to, 7), ...first(WIN.from, WIN.to, 4)],
      undefined,
      {
        pauses: [{ startsOn: '2026-03-04', endsOn: '2026-03-13' }],
      },
    );
    const e = evaluateExperiment(input({ habits: [h] }), spec());
    expect(e.result.sampleSize).toBe(4);
    expect(e.result.value).toBe(1);
    expect(e.outcome).toBe('unclear');
    expect(e.unclearReason).toBe('result_insufficient');
  });

  it('skipped days are left out of the share', () => {
    const h = habit('h1', '2026-01-01', first(WIN.from, WIN.to, 10), undefined, {
      records: [
        ...first(WIN.from, WIN.to, 10).map((localDate) => ({
          localDate,
          value: 1,
          skipped: false,
        })),
        ...dates('2026-03-10', '2026-03-13').map((localDate) => ({
          localDate,
          value: null,
          skipped: true,
        })),
      ],
    });
    const e = evaluateExperiment(input({ habits: [h] }), spec());
    expect(e.result.counts).toEqual({ completed: 10, missed: 0 });
    expect(e.result.value).toBe(1);
  });

  it('an empty window (habit gone) gives no values and unclear', () => {
    const e = evaluateExperiment(input({ habits: [] }), spec());
    expect(e.baseline.value).toBeNull();
    expect(e.result).toEqual({
      range: WIN,
      value: null,
      sampleSize: 0,
      counts: { completed: 0, missed: 0 },
    });
    expect(e.delta).toBeNull();
    expect(e.outcome).toBe('unclear');
  });

  it('improve_by needs a baseline; at_least does not', () => {
    const h = habit('h1', START, first(WIN.from, WIN.to, 13));
    const by = evaluateExperiment(
      input({ habits: [h] }),
      spec({ successRule: { kind: 'improve_by', value: 0.1 } }),
    );
    expect(by.baseline.sampleSize).toBe(0);
    expect(by.target).toBeNull();
    expect(by.outcome).toBe('unclear');
    expect(by.unclearReason).toBe('baseline_insufficient');
    expect(evaluateExperiment(input({ habits: [h] }), spec()).outcome).toBe('helped');
  });

  it('boundary dates: the day before the start is baseline, the start and the last day are the window', () => {
    const h = habit('h1', '2026-01-01', ['2026-02-27', '2026-02-28', '2026-03-13']);
    const s = spec({ successRule: { kind: 'at_least', value: 0 } });
    const e = evaluateExperiment(input({ habits: [h] }), s);
    expect(e.baseline.counts).toEqual({ completed: 1, missed: 13 });
    expect(e.result.counts).toEqual({ completed: 2, missed: 12 });
    // The window must have closed: ending today is still open.
    expect(() => evaluateExperiment(input({ habits: [h], today: '2026-03-13' }), s)).toThrow(
      /closed/,
    );
    expect(
      evaluateExperiment(input({ habits: [h], today: '2026-03-14' }), s).result.counts,
    ).toEqual({
      completed: 2,
      missed: 12,
    });
  });

  it('all habits pooled (overall completion)', () => {
    const a = habit('a', '2026-01-01', first(WIN.from, WIN.to, 14));
    const b = habit('b', '2026-01-01', first(WIN.from, WIN.to, 7));
    const e = evaluateExperiment(
      input({ habits: [a, b] }),
      spec({
        subject: { kind: 'habits', id: null, weekday: null },
        successRule: { kind: 'at_least', value: 0.75 },
      }),
    );
    expect(e.result.counts).toEqual({ completed: 21, missed: 7 });
    expect(e.outcome).toBe('helped');
  });

  it('a frequency habit (3 a week, Saturday weeks) is judged per week', () => {
    // Week 1 (Sat 02-28 … Fri 03-06): 3 done; week 2 (03-07 … 03-13): 1 done → 4 of 6.
    const h = habit('f', '2026-01-03', ['2026-02-28', '2026-03-02', '2026-03-05', '2026-03-09'], {
      kind: 'times_per_period',
      period: 'week',
      timesPerPeriod: 3,
    } as HabitScheduleRule);
    const e = evaluateExperiment(
      input({ habits: [h] }),
      spec({
        subject: { kind: 'habit', id: 'f', weekday: null },
        successRule: { kind: 'at_least', value: 0.6 },
      }),
    );
    expect(e.result.counts).toEqual({ completed: 4, missed: 2 });
    expect(e.outcome).toBe('helped');
    // Same numbers as the registry's weekly values over those weeks.
    const weekly = computeAnalytics(
      input({ habits: [h] }),
      ['habits.completed', 'habits.missed'],
      [
        { granularity: 'week', start: '2026-02-28', end: '2026-03-06' },
        { granularity: 'week', start: '2026-03-07', end: '2026-03-13' },
      ],
    );
    const total = (i: number) => weekly[i]!.periods.reduce((s, p) => s + (p.value as number), 0);
    expect([total(0), total(1)]).toEqual([4, 2]);
  });

  it('one weekday of a habit (Saturdays)', () => {
    const saturdays = dates(BASE.from, WIN.to).filter((d) => isoWeekday(d) === 6);
    expect(saturdays).toEqual(['2026-02-14', '2026-02-21', '2026-02-28', '2026-03-07']);
    const h = habit('h1', '2026-01-01', ['2026-02-28', '2026-03-07', '2026-03-01']);
    const e = evaluateExperiment(
      input({ habits: [h] }),
      spec({
        metricId: 'habits.weekday_completion',
        subject: { kind: 'habit', id: 'h1', weekday: 6 },
        successRule: { kind: 'improve_by', value: 0.5 },
      }),
    );
    expect(e.baseline.counts).toEqual({ completed: 0, missed: 2 });
    expect(e.result.counts).toEqual({ completed: 2, missed: 0 });
    expect(e.delta).toBe(1);
    expect(e.outcome).toBe('helped');
  });
});

describe('evaluateExperiment — tasks and focus', () => {
  const task = (
    id: string,
    dueDate: string | null,
    completedOn: string | null,
  ): AnalyticsTaskInput => ({
    id,
    status: completedOn === null ? 'todo' : 'completed',
    createdOn: '2026-01-01',
    dueDate,
    completedOn,
    archivedOn: null,
  });

  it('on-time share of tasks completed in each window', () => {
    const tasks = [
      task('b1', '2026-02-15', '2026-02-16'),
      task('b2', '2026-02-20', '2026-02-20'),
      task('b3', '2026-02-20', '2026-02-25'),
      task('w1', '2026-03-01', '2026-03-01'),
      task('w2', '2026-03-05', '2026-03-04'),
      task('w3', '2026-03-10', '2026-03-12'),
      task('w4', null, '2026-03-02'),
      task('open', '2026-03-03', null),
    ];
    const e = evaluateExperiment(
      input({ tasks }),
      spec({
        metricId: 'tasks.on_time_rate',
        subject: { kind: 'tasks', id: null, weekday: null },
        successRule: { kind: 'improve_by', value: 0.1 },
      }),
    );
    expect(e.baseline.counts).toEqual({ onTime: 1, due: 3 });
    expect(e.result.counts).toEqual({ onTime: 2, due: 3 });
    expect(e.target).toBe(0.4333);
    expect(e.outcome).toBe('helped');
    // The registry's own tasks.on_time_rate over the same window (one period) agrees.
    const [reg] = computeAnalytics(
      input({ tasks }),
      ['tasks.on_time_rate'],
      [{ granularity: 'week', start: '2026-02-28', end: '2026-03-06' }],
    );
    expect(reg!.periods[0]!.value).toBe(1);
    expect(
      measureExperimentWindow(
        input({ tasks }),
        { metricId: 'tasks.on_time_rate', subject: { kind: 'tasks', id: null, weekday: null } },
        {
          from: '2026-02-28',
          to: '2026-03-06',
        },
      ).value,
    ).toBe(1);
  });

  it('focus seconds per day (a block across midnight split between days)', () => {
    const at = (iso: string) => Date.parse(iso);
    const seg = (id: string, startedAt: string, seconds: number): FocusAnalyticsSegment => ({
      id,
      kind: 'focus',
      status: 'completed',
      startedAt: at(startedAt),
      endedAt: at(startedAt) + seconds * 1000,
      plannedMinutes: Math.ceil(seconds / 60),
      actualSeconds: seconds,
      taskId: null,
      goalId: null,
    });
    // 23:40 Tehran (UTC+3:30) on the window's last day: 20 min in the window, 10 after it.
    const focusSegments = [
      seg('s1', '2026-03-01T06:30:00Z', 3600),
      seg('s2', '2026-03-13T20:10:00Z', 1800),
      seg('s3', '2026-02-20T06:30:00Z', 1400),
    ];
    const e = evaluateExperiment(
      input({ focusSegments }),
      spec({
        metricId: 'focus.time',
        subject: { kind: 'focus', id: null, weekday: null },
        successRule: { kind: 'at_least', value: 300 },
      }),
    );
    expect(e.result.counts).toEqual({ seconds: 3600 + 1200, days: 14 });
    expect(e.result.value).toBe(Math.round(4800 / 14));
    expect(e.baseline.value).toBe(100);
    expect(e.outcome).toBe('helped');
  });
});

describe('progress, advance and the state machine', () => {
  it('progress: day X of N with the value so far, null outside the window', () => {
    const h = habit('h1', '2026-01-01', ['2026-03-14', '2026-03-15', '2026-03-16']);
    const s = spec({ startDate: '2026-03-14', durationDays: 7 });
    const p = experimentProgress(input({ habits: [h] }), s);
    expect(p).toMatchObject({ day: 5, of: 7 });
    // Today (open, not yet missed) is not judged.
    expect(p!.soFar.counts).toEqual({ completed: 3, missed: 1 });
    expect(
      experimentProgress(
        input({ habits: [h] }),
        spec({ startDate: '2026-03-19', durationDays: 7 }),
      ),
    ).toBeNull();
    expect(experimentProgress(input({ habits: [h] }), spec())).toBeNull();
  });

  it('plans the system moves idempotently', () => {
    const rows = [
      { id: 'a', status: 'planned' as const, window: { from: '2026-03-18', to: '2026-03-24' } },
      { id: 'b', status: 'planned' as const, window: { from: '2026-03-19', to: '2026-03-25' } },
      { id: 'c', status: 'running' as const, window: WIN },
      { id: 'd', status: 'planned' as const, window: WIN },
      { id: 'e', status: 'running' as const, window: { from: '2026-03-12', to: '2026-03-18' } },
      { id: 'f', status: 'completed' as const, window: WIN },
      { id: 'g', status: 'cancelled' as const, window: WIN },
    ];
    expect(planExperimentAdvance(rows, TODAY)).toEqual({ start: ['a'], evaluate: ['c', 'd'] });
  });

  it('the transition table', () => {
    expect(Object.keys(EXPERIMENT_TRANSITIONS).sort()).toEqual([...EXPERIMENT_STATUSES].sort());
    expect(canTransitionExperiment('planned', 'running', 'system')).toBe(true);
    expect(canTransitionExperiment('planned', 'running', 'user')).toBe(false);
    expect(canTransitionExperiment('running', 'cancelled', 'user')).toBe(true);
    expect(canTransitionExperiment('running', 'completed', 'user')).toBe(false);
    expect(canTransitionExperiment('completed', 'cancelled', 'user')).toBe(false);
    expect(canTransitionExperiment('cancelled', 'running', 'system')).toBe(false);
  });
});

describe('experimentPlanFromInsight', () => {
  const insight = (
    type: InsightType,
    params: Record<string, number>,
    id: string | null = 'h1',
  ): Insight =>
    ({
      type,
      subject: { kind: id ? 'habit' : 'habits', id, name: null },
      successMeasure: { key: `insights.types.${type}.success`, params },
    }) as unknown as Insight;

  it('follows the insight’s success measure', () => {
    expect(
      experimentPlanFromInsight(insight('low_completion', { targetShare: 0.6, weeks: 4 })),
    ).toEqual({
      metricId: 'habits.completion_rate',
      subject: { kind: 'habit', id: 'h1', weekday: null },
      successRule: { kind: 'at_least', value: 0.6 },
      durationDays: 28,
    });
    expect(
      experimentPlanFromInsight(
        insight('missed_weekday', { weekday: 3, targetShare: 0.7, weeks: 4 }),
      ),
    ).toMatchObject({
      metricId: 'habits.weekday_completion',
      subject: { kind: 'habit', id: 'h1', weekday: 3 },
    });
    expect(
      experimentPlanFromInsight(
        insight('completion_trend_down', { targetShare: 0.7, weeks: 4 }, null),
      ),
    ).toMatchObject({
      subject: { kind: 'habits', id: null, weekday: null },
    });
    expect(
      experimentPlanFromInsight(
        insight('task_overload', { targetCount: 3, horizonDays: 7, weeks: 2 }, null),
      ),
    ).toEqual({
      metricId: 'tasks.on_time_rate',
      subject: { kind: 'tasks', id: null, weekday: null },
      successRule: { kind: 'improve_by', value: 0.1 },
      durationDays: 14,
    });
  });
});
