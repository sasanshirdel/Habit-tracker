/**
 * Property tests for streaks and consistency (P3-05, ADR-0034): seeded random habits of every
 * type (versions with targets, every rule kind the type allows, both calendars, all week starts,
 * pauses, end and archive dates, grace days), random records, a random today and history cap —
 * checked against invariants: longest ≥ current, rates in [0, 1], runs ordered and disjoint, the
 * series add up to the window, range independence, record ranges suffice, adding a completion
 * never shortens the longest streak, and paused days neither break nor extend a streak. Seeds are
 * fixed; a failure names its seed.
 */
import type { HabitScheduleRule, HabitTarget, HabitType } from '@habit/shared-types';
import { describe, expect, it } from 'vitest';
import { formatLocalDate, parseLocalDate } from './dates.js';
import {
  computeMetrics,
  metricsRecordRanges,
  type CompletionSummary,
  type MetricsInput,
  type MetricsResult,
  type StreakRun,
} from './metrics.js';
import { computeSchedule } from './schedule.js';
import { computeStatuses, type StatusRecordInput, type StatusVersionInput } from './status.js';
import { Gen } from './test-support/random.js';

const RUNS = 200;
const TYPES: HabitType[] = ['binary', 'numeric', 'duration', 'frequency', 'negative', 'custom'];

function forEachSeed(fn: (gen: Gen) => void, runs = RUNS): void {
  for (let seed = 1; seed <= runs; seed += 1) {
    const gen = new Gen(seed);
    try {
      fn(gen);
    } catch (error) {
      throw new Error(`seed ${seed}: ${(error as Error).message}`, { cause: error });
    }
  }
}

function targetFor(gen: Gen, type: HabitType): HabitTarget | null {
  switch (type) {
    case 'binary':
    case 'frequency':
      return null;
    case 'numeric':
      return { comparison: 'at_least', value: gen.pick([0.5, 1, 8, 2.25]) };
    case 'duration':
      return { comparison: 'at_least', value: gen.pick([60, 600, 1800]) };
    case 'negative':
      return { comparison: 'at_most', value: gen.pick([0, 0, 1, 3]) };
    case 'custom':
      return gen.bool()
        ? { comparison: 'at_least', value: gen.pick([0.5, 2.5, 10]) }
        : { comparison: 'at_most', value: gen.pick([0, 2.5, 30]) };
  }
}

function ruleFor(gen: Gen, type: HabitType, from: string): HabitScheduleRule {
  for (;;) {
    const rule = gen.rule(from);
    if ((rule.kind === 'times_per_period') === (type === 'frequency')) return rule;
  }
}

/** A value that meets the version's target. */
function metValue(target: HabitTarget | null): number {
  if (target === null) return 1;
  return target.comparison === 'at_least' ? target.value : 0;
}

function randomValue(gen: Gen, type: HabitType, target: HabitTarget | null): number {
  if (target === null) return gen.int(0, 1);
  const t = target.value;
  const v = gen.pick([0, t, t + 1, Math.max(0, t - 1), t * 2]);
  return type === 'duration' || type === 'negative' ? Math.round(v) : Math.round(v * 1000) / 1000;
}

function randomInput(gen: Gen, forceType?: HabitType): MetricsInput {
  const base = gen.input();
  const type = forceType ?? gen.pick(TYPES);
  const versions: StatusVersionInput[] = base.versions.map((v) => ({
    ...v,
    schedule: ruleFor(gen, type, v.effectiveFrom),
    target: targetFor(gen, type),
  }));
  const today = gen.dateNear(base.startsOn, -30, 900);
  const density = gen.pick([0.3, 0.7, 0.95]);
  const records: StatusRecordInput[] = [];
  const first = parseLocalDate(base.startsOn) - 10;
  const last = Math.min(parseLocalDate(today), parseLocalDate('2099-12-31'));
  for (let d = Math.max(first, parseLocalDate('2000-01-01')); d <= last; d += 1) {
    if (!gen.bool(density)) continue;
    const localDate = formatLocalDate(d);
    if (gen.bool(0.08)) {
      records.push({ localDate, value: null, skipped: true });
      continue;
    }
    const target = versions.find(
      (v) => v.effectiveFrom <= localDate && (v.effectiveTo === null || localDate < v.effectiveTo),
    )?.target;
    records.push({
      localDate,
      value: randomValue(gen, type, target ?? targetFor(gen, type)),
      skipped: false,
    });
  }
  const from = gen.dateNear(base.startsOn, -40, 700);
  const to = formatLocalDate(
    Math.min(parseLocalDate(gen.dateNear(from, 0, 365)), parseLocalDate('2099-12-31')),
  );
  return {
    habitType: type,
    startsOn: base.startsOn,
    endsOn: base.endsOn,
    archivedOn: base.archivedOn ?? null,
    versions,
    pauses: base.pauses,
    records,
    today,
    range: { from, to },
    weekStart: gen.weekStart(),
    calendar: gen.calendar(),
    historyMaxDays: gen.bool(0.3) ? gen.int(1, 400) : 1830,
  };
}

/** Metrics with the window set to the whole history, so `streaks` lists every run. */
function allRuns(input: MetricsInput, m: MetricsResult): StreakRun[] {
  if (m.history.from === null || m.history.to === null) return [];
  return computeMetrics({ ...input, range: { from: m.history.from, to: m.history.to } }).streaks;
}

function checkSummary(s: CompletionSummary): void {
  for (const n of [s.completed, s.missed, s.skipped, s.open]) {
    expect(Number.isInteger(n) && n >= 0).toBe(true);
  }
  if (s.completed + s.missed === 0) expect(s.rate).toBeNull();
  else {
    expect(s.rate).toBeGreaterThanOrEqual(0);
    expect(s.rate).toBeLessThanOrEqual(1);
    expect(s.rate).toBe(s.completed / (s.completed + s.missed));
  }
}

describe('metrics invariants (seeded)', () => {
  it('longest ≥ current ≥ 0; runs are ordered, disjoint and non-empty; current is the last run', () => {
    forEachSeed((gen) => {
      const input = randomInput(gen);
      const m = computeMetrics(input);
      expect(m.unit).toBe(input.habitType === 'frequency' ? 'period' : 'day');
      expect(m.longestStreak.length).toBeGreaterThanOrEqual(m.currentStreak.length);
      expect(m.currentStreak.length).toBeGreaterThanOrEqual(0);
      const runs = allRuns(input, m);
      runs.forEach((r, i) => {
        expect(r.length).toBeGreaterThanOrEqual(1);
        expect(r.start <= r.end).toBe(true);
        if (i > 0) expect(runs[i - 1]!.end < r.start).toBe(true);
        expect(r.current).toBe(i === runs.length - 1 && r.current);
      });
      const longest = Math.max(0, ...runs.map((r) => r.length));
      expect(m.longestStreak.length).toBe(longest);
      const last = runs[runs.length - 1];
      expect(m.currentStreak.length).toBe(last?.current ? last.length : 0);
      if (m.history.complete) expect(runs.every((r) => !r.truncated)).toBe(true);
      // Listed streaks overlap the window.
      for (const r of m.streaks) {
        expect(r.end >= m.from && r.start <= m.to).toBe(true);
      }
    });
  });

  it('rates are in [0, 1] and the weekly and monthly series add up to the window', () => {
    forEachSeed((gen) => {
      const m = computeMetrics(randomInput(gen));
      checkSummary(m.completion);
      for (const kind of [m.weekly, m.monthly]) {
        kind.forEach(checkSummary);
        for (const key of ['completed', 'missed', 'skipped', 'open'] as const) {
          expect(kind.reduce((n, b) => n + b[key], 0)).toBe(m.completion[key]);
        }
        expect(kind[0]!.start <= m.from && kind[kind.length - 1]!.end >= m.to).toBe(true);
        kind.forEach((b, i) => {
          if (i > 0) expect(parseLocalDate(b.start)).toBe(parseLocalDate(kind[i - 1]!.end) + 1);
        });
      }
    });
  });

  it('streaks do not depend on the window; reading only metricsRecordRanges is enough', () => {
    forEachSeed((gen) => {
      const input = randomInput(gen);
      const m = computeMetrics(input);
      const other = computeMetrics({
        ...input,
        range: { from: input.today, to: input.today },
      });
      expect(other.currentStreak).toEqual(m.currentStreak);
      expect(other.longestStreak).toEqual(m.longestStreak);
      expect(other.history).toEqual(m.history);

      const spans = metricsRecordRanges(input);
      const inSpans = input.records.filter((r) =>
        spans.some((s) => s.from <= r.localDate && r.localDate <= s.to),
      );
      expect(computeMetrics({ ...input, records: inSpans })).toEqual(m);
    });
  });

  it('adding a completion never shortens the longest streak nor lowers completions', () => {
    forEachSeed((gen) => {
      const input = randomInput(gen);
      const m = computeMetrics(input);
      if (m.history.from === null || m.history.to === null) return;
      const taken = new Set(input.records.map((r) => r.localDate));
      const day = gen.dateNear(
        m.history.from,
        0,
        parseLocalDate(m.history.to) - parseLocalDate(m.history.from),
      );
      if (taken.has(day)) return;
      const [state] = computeSchedule({ ...input, range: { from: day, to: day } }).days;
      if (state!.state === 'inactive') return;
      const target = input.versions.find((v) => v.id === state!.versionId)!.target;
      const added: StatusRecordInput = {
        localDate: day,
        value: metValue(target),
        skipped: false,
      };
      const more: MetricsInput = { ...input, records: [...input.records, added] };
      expect(computeMetrics(more).longestStreak.length).toBeGreaterThanOrEqual(
        m.longestStreak.length,
      );
      const whole = { from: m.history.from, to: m.history.to };
      expect(computeMetrics({ ...more, range: whole }).completion.completed).toBeGreaterThanOrEqual(
        computeMetrics({ ...input, range: whole }).completion.completed,
      );
    });
  });

  it('day habits: the run lengths add up to the completed days of the history', () => {
    forEachSeed((gen) => {
      const input = randomInput(
        gen,
        gen.pick(['binary', 'numeric', 'negative', 'custom'] as const),
      );
      const m = computeMetrics(input);
      if (m.history.from === null || m.history.to === null) return;
      const whole = computeMetrics({ ...input, range: { from: m.history.from, to: m.history.to } });
      expect(whole.streaks.reduce((n, r) => n + r.length, 0)).toBe(whole.completion.completed);
    });
  });
});

describe('paused days neither break nor extend a streak (reference model)', () => {
  /** Runs of a day sequence, the obvious way: C extends, M breaks, anything else is ignored. */
  function referenceRuns(days: { date: string; status: string }[]): Omit<StreakRun, 'truncated'>[] {
    const runs: Omit<StreakRun, 'truncated'>[] = [];
    let cur: Omit<StreakRun, 'truncated'> | null = null;
    for (const d of days) {
      if (d.status === 'completed') {
        cur ??= { start: d.date, end: d.date, length: 0, current: false };
        cur.length += 1;
        cur.end = d.date;
      } else if (d.status === 'missed') {
        if (cur) runs.push(cur);
        cur = null;
      }
    }
    if (cur) runs.push({ ...cur, current: true });
    return runs;
  }

  it('pausing a block equals dropping its days from the sequence', () => {
    forEachSeed((gen) => {
      const startsOn = gen.dateNear('2024-01-01', -300, 300);
      const today = gen.dateNear(startsOn, 5, 500);
      const records: StatusRecordInput[] = [];
      for (let d = parseLocalDate(startsOn); d <= parseLocalDate(today); d += 1) {
        const r = gen.next();
        if (r < 0.75) records.push({ localDate: formatLocalDate(d), value: 1, skipped: false });
        else if (r < 0.8)
          records.push({ localDate: formatLocalDate(d), value: null, skipped: true });
      }
      const input: MetricsInput = {
        habitType: 'binary',
        startsOn,
        endsOn: null,
        archivedOn: null,
        versions: [
          {
            id: 'v1',
            effectiveFrom: startsOn,
            effectiveTo: null,
            schedule: gen.bool()
              ? { kind: 'daily' }
              : { kind: 'weekdays', daysOfWeek: gen.subset([1, 2, 3, 4, 5, 6, 7]) },
            target: null,
            graceDays: gen.int(0, 3),
            weekStart: 'monday',
            calendar: 'gregorian',
          },
        ],
        pauses: [],
        records,
        today,
        range: { from: startsOn, to: today },
        weekStart: 'monday',
        calendar: 'gregorian',
      };
      const blockFrom = gen.dateNear(startsOn, 0, parseLocalDate(today) - parseLocalDate(startsOn));
      const blockTo = formatLocalDate(
        Math.min(parseLocalDate(today), parseLocalDate(blockFrom) + gen.int(0, 30)),
      );
      const before = computeStatuses({ ...input, range: { from: startsOn, to: today } }).days;
      const expected = referenceRuns(before.filter((d) => d.date < blockFrom || d.date > blockTo));
      const paused = computeMetrics({
        ...input,
        pauses: [{ startsOn: blockFrom, endsOn: blockTo }],
      });
      expect(paused.streaks.map(({ truncated: _t, ...r }) => r)).toEqual(expected);
      expect(paused.longestStreak.length).toBe(Math.max(0, ...expected.map((r) => r.length)));
    });
  });
});
