/**
 * Property tests of the insight detectors (P6-03, ADR-0057): seeded random accounts (habits with
 * random schedules and completion, tasks) checked against the confidence contract — no insight
 * below its detector's minimum data, and `high` never below every high threshold. No fast-check:
 * the in-repo seeded generator (ADR-0029); a failure names its seed.
 */
import { describe, expect, it } from 'vitest';
import type { HabitScheduleRule, Insight } from '@habit/shared-types';
import type { AnalyticsHabitInput, AnalyticsInput, AnalyticsTaskInput } from './analytics.js';
import { addDays } from './dates.js';
import { detectInsights, INSIGHT_RULES } from './insights.js';
import type { ReviewTaskStatus } from './reviews.js';
import { Gen } from './test-support/random.js';

const RUNS = 120;
const TODAY = '2030-03-13';

function forEachSeed(fn: (gen: Gen) => void): void {
  for (let seed = 1; seed <= RUNS; seed += 1) {
    try {
      fn(new Gen(seed));
    } catch (error) {
      throw new Error(`seed ${seed}: ${(error as Error).message}`, { cause: error });
    }
  }
}

function randomHabit(
  gen: Gen,
  n: number,
  weekStart: AnalyticsInput['weekStart'],
): AnalyticsHabitInput {
  const startsOn = gen.dateNear(TODAY, -110, -1);
  const frequency = gen.bool(0.2);
  const schedule: HabitScheduleRule = frequency
    ? { kind: 'times_per_period', period: 'week', timesPerPeriod: gen.int(1, 5) }
    : gen.bool(0.5)
      ? { kind: 'daily' }
      : { kind: 'weekdays', daysOfWeek: gen.subset([1, 2, 3, 4, 5, 6, 7]) };
  const p = gen.next();
  const skipWeekday = gen.bool(0.3) ? gen.int(1, 7) : 0;
  const records: AnalyticsHabitInput['records'][number][] = [];
  for (let d = startsOn; d < TODAY; d = addDays(d, 1)) {
    const wd = ((new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
    if (wd === skipWeekday && gen.bool(0.9)) continue;
    if (gen.bool(0.05)) records.push({ localDate: d, value: null, skipped: true });
    else if (gen.next() < p) records.push({ localDate: d, value: 1, skipped: false });
  }
  return {
    id: `h${String(n).padStart(2, '0')}`,
    habitType: frequency ? 'frequency' : 'binary',
    startsOn,
    endsOn: null,
    archivedOn: gen.bool(0.1) ? gen.dateNear(TODAY, -20, 5) : null,
    versions: [
      {
        id: `h${n}-v1`,
        effectiveFrom: startsOn,
        effectiveTo: null,
        schedule,
        target: null,
        graceDays: gen.int(0, 2),
        weekStart,
        calendar: 'solar_hijri',
      },
    ],
    pauses: [],
    records,
  };
}

function randomTasks(gen: Gen): AnalyticsTaskInput[] {
  const statuses: ReviewTaskStatus[] = ['todo', 'in_progress', 'completed', 'cancelled'];
  return Array.from({ length: gen.int(0, 40) }, (_, i) => {
    const status = gen.pick(statuses);
    const createdOn = gen.dateNear(TODAY, -70, 0);
    return {
      id: `t${String(i).padStart(2, '0')}`,
      status,
      createdOn,
      dueDate: gen.bool(0.7) ? gen.dateNear(TODAY, -20, 14) : null,
      completedOn: status === 'completed' ? gen.dateNear(createdOn, 0, 20) : null,
      archivedOn: gen.bool(0.05) ? gen.dateNear(TODAY, -5, 0) : null,
    };
  });
}

function randomInput(gen: Gen): AnalyticsInput {
  const weekStart = gen.weekStart();
  return {
    today: TODAY,
    timeZone: 'Asia/Tehran',
    weekStart,
    calendar: 'solar_hijri',
    habits: Array.from({ length: gen.int(0, 5) }, (_, n) => randomHabit(gen, n, weekStart)),
    goals: [],
    tasks: randomTasks(gen),
    focusSegments: [],
  };
}

/** Every threshold the insight's confidence claims, checked on its own evidence. */
function checkContract(i: Insight): void {
  const e = i.evidence;
  const c = e.comparison;
  switch (i.type) {
    case 'high_completion':
    case 'low_completion': {
      const r = INSIGHT_RULES.completion;
      expect(e.sampleSize).toBeGreaterThanOrEqual(r.minJudged);
      if (i.confidence !== 'low') expect(e.sampleSize).toBeGreaterThanOrEqual(r.mediumJudged);
      if (i.confidence === 'high') {
        expect(e.sampleSize).toBeGreaterThanOrEqual(r.highJudged);
        expect(e.periodsWithData).toBeGreaterThanOrEqual(r.highPeriods);
      }
      const share = e.values.share!;
      if (i.type === 'high_completion') expect(share).toBeGreaterThanOrEqual(r.highShare);
      else expect(share).toBeLessThanOrEqual(r.lowShare);
      break;
    }
    case 'completion_trend_up':
    case 'completion_trend_down': {
      const r = INSIGHT_RULES.trend;
      for (const s of [e, c!]) {
        expect(s.sampleSize).toBeGreaterThanOrEqual(r.minJudged);
        expect(s.periodsWithData).toBeGreaterThanOrEqual(r.minPeriods);
        if (i.confidence !== 'low') expect(s.sampleSize).toBeGreaterThanOrEqual(r.mediumJudged);
        if (i.confidence === 'high') {
          expect(s.sampleSize).toBeGreaterThanOrEqual(r.highJudged);
          expect(s.periodsWithData).toBeGreaterThanOrEqual(r.highPeriods);
        }
      }
      const change = e.values.share! - c!.values.share!;
      expect(Math.abs(change)).toBeGreaterThanOrEqual(r.minChange);
      if (i.confidence === 'high') expect(Math.abs(change)).toBeGreaterThanOrEqual(r.highChange);
      expect(change > 0).toBe(i.type === 'completion_trend_up');
      break;
    }
    case 'missed_weekday': {
      const r = INSIGHT_RULES.weekday;
      expect(e.sampleSize).toBeGreaterThanOrEqual(r.minSamples);
      expect(c!.sampleSize).toBeGreaterThanOrEqual(r.minOtherSamples);
      expect(e.values.missed).toBeGreaterThanOrEqual(r.minMissed);
      const gap = c!.values.share! - e.values.share!;
      expect(gap).toBeGreaterThanOrEqual(r.minGap);
      if (i.confidence !== 'low') expect(e.sampleSize).toBeGreaterThanOrEqual(r.mediumSamples);
      if (i.confidence === 'high') {
        expect(e.sampleSize).toBeGreaterThanOrEqual(r.highSamples);
        expect(c!.sampleSize).toBeGreaterThanOrEqual(r.highOtherSamples);
        expect(gap).toBeGreaterThanOrEqual(r.highGap);
      }
      break;
    }
    case 'task_overload': {
      const r = INSIGHT_RULES.overload;
      expect(e.values.open).toBeGreaterThanOrEqual(r.minOpen);
      expect(c!.values.weeks).toBeGreaterThanOrEqual(r.minHistoryWeeks);
      expect(
        e.values.open! / Math.max(1, c!.values.completed! / c!.values.weeks!),
      ).toBeGreaterThanOrEqual(r.minRatio);
      if (i.confidence !== 'low') expect(c!.sampleSize).toBeGreaterThanOrEqual(r.mediumCompleted);
      if (i.confidence === 'high') {
        expect(c!.sampleSize).toBeGreaterThanOrEqual(r.highCompleted);
        expect(c!.values.weeks).toBeGreaterThanOrEqual(r.historyWeeks);
      }
      break;
    }
  }
}

describe('insight confidence contract (seeded)', () => {
  it('never claims a confidence its evidence does not meet', () => {
    let seen = 0;
    const types = new Set<string>();
    forEachSeed((gen) => {
      const input = randomInput(gen);
      for (const i of detectInsights(input)) {
        checkContract(i);
        seen += 1;
        types.add(`${i.type}/${i.confidence}`);
      }
    });
    // The generator reaches every detector (otherwise the property says nothing).
    expect(seen).toBeGreaterThan(50);
    for (const t of ['high_completion', 'low_completion', 'missed_weekday', 'task_overload'])
      expect(
        [...types].some((x) => x.startsWith(t)),
        t,
      ).toBe(true);
  });

  it('is deterministic and independent of input order', () => {
    forEachSeed((gen) => {
      const input = randomInput(gen);
      const a = detectInsights(input);
      const b = detectInsights({
        ...input,
        habits: [...input.habits].reverse(),
        tasks: [...input.tasks].reverse(),
      });
      expect(JSON.stringify(b)).toBe(JSON.stringify(a));
      expect(new Set(a.map((i) => i.id)).size).toBe(a.length);
    });
  });

  it('removing data never raises confidence to high (records cut to the last 2 weeks)', () => {
    forEachSeed((gen) => {
      const input = randomInput(gen);
      const cut = addDays(TODAY, -14);
      const thin: AnalyticsInput = {
        ...input,
        habits: input.habits.map((h) => ({
          ...h,
          startsOn: h.startsOn < cut ? cut : h.startsOn,
          versions: h.versions.map((v) => ({
            ...v,
            effectiveFrom: v.effectiveFrom < cut ? cut : v.effectiveFrom,
          })),
          records: h.records.filter((r) => r.localDate >= cut),
        })),
        tasks: [],
      };
      for (const i of detectInsights(thin)) {
        // At most one or two closed weeks of data: never high, and no trend.
        expect(i.confidence).not.toBe('high');
        expect(i.type.startsWith('completion_trend')).toBe(false);
      }
    });
  });
});
