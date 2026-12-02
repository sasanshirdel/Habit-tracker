import { describe, expect, it } from 'vitest';
import type { HabitScheduleRule, Insight } from '@habit/shared-types';
import { INSIGHT_TYPES } from '@habit/shared-types';
import type { AnalyticsHabitInput, AnalyticsInput, AnalyticsTaskInput } from './analytics.js';
import { addDays, isoWeekdayOf, parseLocalDate } from './dates.js';
import {
  closedWeeks,
  confidenceOf,
  detectInsights,
  INSIGHT_RULES,
  INSIGHT_RULES_VERSION,
} from './insights.js';

// Backlog P6-03 (ADR-0057, docs/metrics.md §8): golden fixtures per detector in a Tehran account
// (Solar Hijri months, weeks from Saturday). Today is Wednesday 2026-03-18, so the closed weeks
// are the 12 Saturday–Friday weeks 2025-12-20 … 2026-03-13 (the running week is never read).

const TODAY = '2026-03-18';
const FIRST = '2025-12-20';
const LAST = '2026-03-13';
const LAST4 = '2026-02-14';

function dates(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
const weekday = (d: string) => isoWeekdayOf(parseLocalDate(d));

function habit(
  id: string,
  startsOn: string,
  done: readonly string[],
  schedule: HabitScheduleRule = { kind: 'daily' },
  extra: Partial<AnalyticsHabitInput> = {},
): AnalyticsHabitInput {
  return {
    id,
    habitType: 'binary',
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

function input(parts: Partial<AnalyticsInput>): AnalyticsInput {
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

/** Completed every day but two in the last four weeks. */
const steady = habit(
  'h1-steady',
  FIRST,
  dates(FIRST, LAST).filter((d) => d !== '2026-02-20' && d !== '2026-03-05'),
);
/** Completed every day except Mondays (ISO 1), for twelve weeks. */
const mondays = habit(
  'h2-mondays',
  FIRST,
  dates(FIRST, LAST).filter((d) => weekday(d) !== 1),
);
/** Started four weeks ago; completed on 5 of 28 days, spread over the weekdays. */
const sparse = habit('h3-sparse', LAST4, [
  '2026-02-14',
  '2026-02-17',
  '2026-02-23',
  '2026-03-04',
  '2026-03-12',
]);

const byType = (list: Insight[], type: Insight['type'], subject?: string) =>
  list.filter((i) => i.type === type && (subject === undefined || i.subject.id === subject));

describe('closed weeks', () => {
  it('are whole Saturday–Friday weeks that ended before today', () => {
    const weeks = closedWeeks(input({}), 12);
    expect(weeks).toHaveLength(12);
    expect(weeks[0]).toEqual({ granularity: 'week', start: FIRST, end: '2025-12-26' });
    expect(weeks.at(-1)).toEqual({ granularity: 'week', start: '2026-03-07', end: LAST });
    expect(weeks.every((w) => weekday(w.start) === 6)).toBe(true);
  });
});

describe('confidenceOf', () => {
  it('is nothing below the minimum and high only with the medium checks', () => {
    for (const min of [false, true])
      for (const medium of [false, true])
        for (const high of [false, true]) {
          const c = confidenceOf({ min, medium, high });
          if (!min) expect(c).toBeNull();
          else if (medium && high) expect(c).toBe('high');
          else if (medium) expect(c).toBe('medium');
          else expect(c).toBe('low');
        }
  });
});

describe('golden: Tehran, Solar Hijri, weeks from Saturday', () => {
  const result = detectInsights(input({ habits: [sparse, mondays, steady] }));

  it('high completion: 26 of 28 judged days in the last 4 weeks, high confidence', () => {
    const [i] = byType(result, 'high_completion', 'h1-steady');
    expect(i).toBeDefined();
    expect(i!.confidence).toBe('high');
    expect(i!.metricId).toBe('habits.completion_rate');
    expect(i!.range).toEqual({ from: LAST4, to: LAST });
    expect(i!.evidence).toMatchObject({ sampleSize: 28, periodsWithData: 4, comparison: null });
    expect(i!.description).toEqual({
      key: 'insights.types.high_completion.description',
      params: { completedCount: 26, judgedCount: 28, share: 0.93, weeks: 4 },
    });
    expect(i!.action).toEqual({
      key: 'insights.types.high_completion.action',
      params: {},
      target: 'habit',
    });
    expect(i!.successMeasure.params).toEqual({ targetShare: 0.8, weeks: 4 });
    expect(i!.id).toBe(
      `v${INSIGHT_RULES_VERSION}:high_completion:habit:h1-steady:${LAST4}..${LAST}`,
    );
    expect(i!.key).toBe('high_completion:habit:h1-steady');
    expect(i!.subject).toEqual({ kind: 'habit', id: 'h1-steady', name: null });
  });

  it('missed weekday: 0 of 12 Mondays against 72 of 72 other days, high confidence', () => {
    const [i] = byType(result, 'missed_weekday', 'h2-mondays');
    expect(i).toBeDefined();
    expect(i!.confidence).toBe('high');
    expect(i!.metricId).toBe('habits.weekday_completion');
    expect(i!.range).toEqual({ from: FIRST, to: LAST });
    expect(i!.evidence.values).toEqual({
      weekday: 1,
      completed: 0,
      missed: 12,
      judged: 12,
      share: 0,
    });
    expect(i!.evidence.comparison!.values).toEqual({
      completed: 72,
      missed: 0,
      judged: 72,
      share: 1,
    });
    expect(i!.description.params).toEqual({
      weekday: 1,
      completedCount: 0,
      judgedCount: 12,
      share: 0,
      otherShare: 1,
      weeks: 12,
    });
    expect(i!.successMeasure.params).toEqual({ weekday: 1, targetShare: 0.5, weeks: 4 });
    // No other weekday of the steady habit stands out.
    expect(byType(result, 'missed_weekday', 'h1-steady')).toEqual([]);
  });

  it('low completion: 5 of 28 judged days, high confidence; no weekday stands out', () => {
    const [i] = byType(result, 'low_completion', 'h3-sparse');
    expect(i).toBeDefined();
    expect(i!.confidence).toBe('high');
    expect(i!.description.params).toEqual({
      completedCount: 5,
      judgedCount: 28,
      share: 0.18,
      weeks: 4,
    });
    // Target: share + 20 points, rounded up to 5 points.
    expect(i!.successMeasure.params).toEqual({ targetShare: 0.4, weeks: 4 });
    expect(byType(result, 'missed_weekday', 'h3-sparse')).toEqual([]);
  });

  it('declining trend: 78 of 84 in weeks 1–6 against 81 of 112 in weeks 7–12', () => {
    const [i] = byType(result, 'completion_trend_down');
    expect(i).toBeDefined();
    expect(i!.subject).toEqual({ kind: 'habits', id: null, name: null });
    expect(i!.confidence).toBe('high');
    expect(i!.range).toEqual({ from: '2026-01-31', to: LAST });
    expect(i!.evidence.comparison!.range).toEqual({ from: FIRST, to: '2026-01-30' });
    expect(i!.evidence.values).toMatchObject({ completed: 81, judged: 112 });
    expect(i!.evidence.comparison!.values).toMatchObject({ completed: 78, judged: 84 });
    expect(i!.description.params).toEqual({
      recentShare: 0.72,
      earlierShare: 0.93,
      recentJudged: 112,
      earlierJudged: 84,
      weeks: 6,
    });
    expect(byType(result, 'completion_trend_up')).toEqual([]);
  });

  it('lists high confidence first, then detector order, then subject; deterministic', () => {
    expect(result.map((i) => i.key)).toEqual([
      'high_completion:habit:h1-steady',
      'high_completion:habit:h2-mondays',
      'low_completion:habit:h3-sparse',
      'completion_trend_down:habits:-',
      'missed_weekday:habit:h2-mondays',
    ]);
    const again = detectInsights(input({ habits: [steady, sparse, mondays] }));
    expect(JSON.stringify(again)).toBe(JSON.stringify(result));
  });

  it('ignores the running week: records after the last closed week change nothing', () => {
    const later = habit('h1-steady', FIRST, [...steady.records.map((r) => r.localDate), TODAY]);
    const r = detectInsights(input({ habits: [sparse, mondays, later] }));
    expect(JSON.stringify(r)).toBe(JSON.stringify(result));
  });

  it('a rising trend is reported as completion_trend_up', () => {
    const rising = habit(
      'h4-rising',
      FIRST,
      dates(FIRST, LAST).filter((d) => d >= '2026-01-31' || weekday(d) === 6),
    );
    const r = detectInsights(input({ habits: [rising] }));
    const [i] = byType(r, 'completion_trend_up');
    expect(i!.description.params).toMatchObject({ recentShare: 1, earlierShare: 0.14 });
    expect(i!.confidence).toBe('high');
    expect(i!.successMeasure.params).toEqual({ targetShare: 1, weeks: 4 });
  });
});

describe('minimum data: nothing below the thresholds', () => {
  it('a new account has no insights', () => {
    expect(detectInsights(input({}))).toEqual([]);
  });

  it('a habit started 5 days before the last closed week ended says nothing', () => {
    const h = habit('h-new', '2026-03-09', dates('2026-03-09', LAST));
    expect(detectInsights(input({ habits: [h] }))).toEqual([]);
  });

  it('8–13 judged occurrences give low confidence, 14–27 medium', () => {
    const low = habit('h-a', '2026-03-03', dates('2026-03-03', LAST)); // 11 days
    const medium = habit('h-b', '2026-02-24', dates('2026-02-24', LAST)); // 18 days
    const r = detectInsights(input({ habits: [low, medium] }));
    expect(byType(r, 'high_completion', 'h-a')[0]!.confidence).toBe('low');
    expect(byType(r, 'high_completion', 'h-b')[0]!.confidence).toBe('medium');
  });

  it('a share between the low and high limits says nothing', () => {
    const half = habit(
      'h-half',
      LAST4,
      dates(LAST4, LAST).filter((_, i) => i % 2 === 0),
    );
    const r = detectInsights(input({ habits: [half] }));
    expect(byType(r, 'high_completion')).toEqual([]);
    expect(byType(r, 'low_completion')).toEqual([]);
  });

  it('archived and ended habits get no per-habit insight', () => {
    const archived = { ...steady, id: 'h-arch', archivedOn: '2026-03-15' };
    const ended = { ...steady, id: 'h-end', endsOn: '2026-03-14' };
    const r = detectInsights(input({ habits: [archived, ended] }));
    expect(r.filter((i) => i.subject.kind === 'habit')).toEqual([]);
  });

  it('a weekday with 3 judged dates is not a pattern', () => {
    const h = habit(
      'h-short',
      '2026-02-21',
      dates('2026-02-21', LAST).filter((d) => weekday(d) !== 3),
    );
    const r = detectInsights(input({ habits: [h] }));
    expect(byType(r, 'missed_weekday')).toEqual([]);
  });

  it('a weekly habit (frequency) has no weekday insight', () => {
    const h: AnalyticsHabitInput = {
      ...habit(
        'h-freq',
        FIRST,
        dates(FIRST, LAST).filter((d) => weekday(d) === 6),
        {
          kind: 'times_per_period',
          period: 'week',
          timesPerPeriod: 3,
        },
      ),
      habitType: 'frequency',
    };
    const r = detectInsights(input({ habits: [h] }));
    expect(byType(r, 'missed_weekday')).toEqual([]);
    // 1 of 3 per week for 4 weeks = 4 of 12 → low completion (0.33), 12 judged → low confidence.
    const [low] = byType(r, 'low_completion');
    expect(low!.description.params).toMatchObject({ completedCount: 4, judgedCount: 12 });
    expect(low!.confidence).toBe('low');
  });
});

describe('task overload', () => {
  const task = (id: string, t: Partial<AnalyticsTaskInput>): AnalyticsTaskInput => ({
    id,
    status: 'todo',
    createdOn: '2026-01-03',
    dueDate: null,
    completedOn: null,
    archivedOn: null,
    ...t,
  });
  // One task completed in each of the last 6 closed weeks (on its Monday).
  const done = closedWeeks(input({}), 6).map((w, i) =>
    task(`t-done-${i}`, { status: 'completed', completedOn: addDays(w.start, 2) }),
  );
  const overdue = [1, 2, 3].map((n) =>
    task(`t-over-${n}`, { createdOn: '2026-03-01', dueDate: '2026-03-10' }),
  );
  const soon = ['2026-03-18', '2026-03-20', '2026-03-22', '2026-03-24'].map((d, n) =>
    task(`t-soon-${n}`, { dueDate: d }),
  );

  it('7 open tasks overdue or due within 7 days against 1 completed per week: medium', () => {
    const r = detectInsights(input({ tasks: [...done, ...overdue, ...soon] }));
    const [i] = byType(r, 'task_overload');
    expect(i).toBeDefined();
    expect(i!.confidence).toBe('medium');
    expect(i!.metricId).toBe('tasks.overdue');
    expect(i!.range).toEqual({ from: TODAY, to: '2026-03-24' });
    expect(i!.description.params).toEqual({
      overdueCount: 3,
      dueSoonCount: 4,
      horizonDays: 7,
      perWeek: 1,
      weeks: 6,
    });
    expect(i!.evidence.comparison!.values).toEqual({ completed: 6, weeks: 6, perWeek: 1 });
    expect(i!.successMeasure.params).toEqual({ targetCount: 1, horizonDays: 7, weeks: 2 });
    expect(i!.action.target).toBe('tasks');
  });

  it('due after the horizon, cancelled, completed or archived tasks do not count', () => {
    const extra = [
      task('t-late', { dueDate: '2026-03-25' }),
      task('t-cancel', { status: 'cancelled', dueDate: '2026-03-10' }),
      task('t-arch', { dueDate: '2026-03-19', archivedOn: '2026-03-16' }),
    ];
    const r = detectInsights(
      input({ tasks: [...done, ...overdue.slice(0, 2), soon[0]!, ...extra] }),
    );
    expect(byType(r, 'task_overload')).toEqual([]);
  });

  it('needs 4 weeks of task history', () => {
    const recent = [...overdue, ...soon].map((t) => ({ ...t, createdOn: '2026-02-28' }));
    expect(byType(detectInsights(input({ tasks: recent })), 'task_overload')).toEqual([]);
  });

  it('as many open tasks as are usually completed is not overload', () => {
    const busy = closedWeeks(input({}), 6).flatMap((w, i) =>
      [0, 1, 2, 3, 4].map((k) =>
        task(`t-b-${i}-${k}`, { status: 'completed', completedOn: addDays(w.start, k) }),
      ),
    );
    const r = detectInsights(input({ tasks: [...busy, ...overdue, ...soon] }));
    expect(byType(r, 'task_overload')).toEqual([]);
  });
});

describe('insight shape', () => {
  it('every type has description, action and success keys under insights.types.<type>', () => {
    const r = detectInsights(input({ habits: [steady, mondays, sparse] }));
    for (const i of r) {
      expect(INSIGHT_TYPES).toContain(i.type);
      for (const m of [i.description, i.action, i.successMeasure]) {
        expect(m.key.startsWith(`insights.types.${i.type}.`)).toBe(true);
        for (const v of Object.values(m.params)) expect(typeof v).toBe('number');
      }
    }
  });

  it('caps the number of insights', () => {
    const many = Array.from({ length: 30 }, (_, n) => ({
      ...steady,
      id: `h-${String(n).padStart(2, '0')}`,
    }));
    expect(detectInsights(input({ habits: many }), { maxInsights: 5 })).toHaveLength(5);
    expect(detectInsights(input({ habits: many }))).toHaveLength(20);
  });

  it('documents every threshold used', () => {
    expect(INSIGHT_RULES.completion.minJudged).toBeLessThan(INSIGHT_RULES.completion.mediumJudged);
    expect(INSIGHT_RULES.completion.mediumJudged).toBeLessThan(INSIGHT_RULES.completion.highJudged);
    expect(INSIGHT_RULES.trend.minJudged).toBeLessThan(INSIGHT_RULES.trend.highJudged);
    expect(INSIGHT_RULES.weekday.minSamples).toBeLessThan(INSIGHT_RULES.weekday.highSamples);
  });
});
