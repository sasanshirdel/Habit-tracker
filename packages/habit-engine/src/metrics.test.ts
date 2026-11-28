/**
 * Streaks and consistency (P3-05, ADR-0034): the golden datasets in
 * `test-support/fixtures/metrics/*.json` (expected values worked out by hand from
 * `docs/metrics.md`), then record ranges, edge cases and refused input.
 */
import { describe, expect, it } from 'vitest';
import { ScheduleInputError } from './errors.js';
import {
  computeMetrics,
  METRICS_LIMITS,
  metricsRecordRanges,
  type MetricsInput,
} from './metrics.js';
import { loadMetricsFixtures } from './test-support/metrics-fixtures.js';

const fixtures = loadMetricsFixtures();

describe('golden datasets', () => {
  it('has datasets for every habit kind the issue names', () => {
    const types = new Set(fixtures.map((f) => f.input.habitType));
    expect([...types].sort()).toEqual(
      ['binary', 'custom', 'duration', 'frequency', 'negative', 'numeric'].sort(),
    );
    expect(fixtures.length).toBeGreaterThanOrEqual(20);
  });

  it.each(fixtures.map((f) => [`${f.file}: ${f.name}`, f] as const))('%s', (_name, f) => {
    expect(computeMetrics(f.input)).toMatchObject(f.expected);
  });
});

const DAILY: MetricsInput = {
  habitType: 'binary',
  startsOn: '2026-01-05',
  endsOn: null,
  archivedOn: null,
  versions: [
    {
      id: 'v1',
      effectiveFrom: '2026-01-05',
      effectiveTo: null,
      schedule: { kind: 'daily' },
      target: null,
      graceDays: 0,
      weekStart: 'monday',
      calendar: 'gregorian',
    },
  ],
  pauses: [],
  records: [],
  today: '2026-01-10',
  range: { from: '2026-01-05', to: '2026-01-10' },
  weekStart: 'monday',
  calendar: 'gregorian',
};

const WEEKLY_3: MetricsInput = {
  ...DAILY,
  habitType: 'frequency',
  versions: [
    {
      ...DAILY.versions[0]!,
      schedule: { kind: 'times_per_period', period: 'week', timesPerPeriod: 3 },
    },
  ],
};

describe('metricsRecordRanges', () => {
  it('is the history and the window up to today, merged', () => {
    expect(metricsRecordRanges(DAILY)).toEqual([{ from: '2026-01-05', to: '2026-01-10' }]);
    expect(
      metricsRecordRanges({ ...DAILY, range: { from: '2025-12-01', to: '2026-03-01' } }),
    ).toEqual([{ from: '2025-12-01', to: '2026-01-10' }]);
  });

  it('keeps a far-away window separate from the capped history (no unbounded read)', () => {
    const ranges = metricsRecordRanges({
      ...DAILY,
      startsOn: '2001-01-01',
      versions: [{ ...DAILY.versions[0]!, effectiveFrom: '2001-01-01' }],
      today: '2026-01-10',
      range: { from: '2002-01-01', to: '2002-12-31' },
    });
    expect(ranges).toEqual([
      { from: '2002-01-01', to: '2002-12-31' },
      { from: '2021-01-07', to: '2026-01-10' },
    ]);
    expect(METRICS_LIMITS.historyMaxDays).toBe(1830);
  });

  it('widens to whole frequency periods', () => {
    expect(metricsRecordRanges({ ...WEEKLY_3, today: '2026-01-14' })).toEqual([
      { from: '2026-01-05', to: '2026-01-18' },
    ]);
  });

  it('reads nothing after today and nothing for a habit that has not started', () => {
    expect(metricsRecordRanges({ ...DAILY, today: '2026-01-01', range: DAILY.range })).toEqual([]);
  });
});

describe('computeMetrics', () => {
  it('a window entirely after today counts nothing but still lists its buckets', () => {
    const m = computeMetrics({ ...DAILY, range: { from: '2026-02-02', to: '2026-02-08' } });
    expect(m.completion).toEqual({ completed: 0, missed: 0, skipped: 0, open: 0, rate: null });
    expect(m.weekly).toHaveLength(1);
    expect(m.weekly[0]).toMatchObject({ start: '2026-02-02', end: '2026-02-08', rate: null });
    expect(m.streaks).toEqual([]);
  });

  it('lists only streaks overlapping the window, but current/longest use the whole history', () => {
    const records = ['2026-01-05', '2026-01-06', '2026-01-08'].map((localDate) => ({
      localDate,
      value: 1,
      skipped: false,
    }));
    const m = computeMetrics({
      ...DAILY,
      records,
      today: '2026-01-09',
      range: { from: '2026-01-08', to: '2026-01-09' },
    });
    expect(m.streaks).toEqual([
      { start: '2026-01-08', end: '2026-01-08', length: 1, current: true, truncated: false },
    ]);
    expect(m.longestStreak).toMatchObject({ length: 2, start: '2026-01-05' });
    expect(m.currentStreak).toMatchObject({ length: 1, start: '2026-01-08' });
  });

  it('a week with nothing required (fully paused) is excused: neither breaks nor extends', () => {
    const records = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-19', '2026-01-20'].map(
      (localDate) => ({ localDate, value: 1, skipped: false }),
    );
    const m = computeMetrics({
      ...WEEKLY_3,
      records: [...records, { localDate: '2026-01-21', value: 1, skipped: false }],
      pauses: [{ startsOn: '2026-01-12', endsOn: '2026-01-18' }],
      today: '2026-01-26',
      range: { from: '2026-01-05', to: '2026-01-26' },
    });
    expect(m.currentStreak).toMatchObject({ length: 2, start: '2026-01-05', end: '2026-01-25' });
    expect(m.weekly[1]).toMatchObject({ completed: 0, missed: 0, open: 0, rate: null });
  });

  it('Solar Hijri months and Saturday weeks bucket the series', () => {
    const m = computeMetrics({
      ...DAILY,
      startsOn: '2026-03-14',
      versions: [{ ...DAILY.versions[0]!, effectiveFrom: '2026-03-14' }],
      today: '2026-03-25',
      range: { from: '2026-03-14', to: '2026-03-25' },
      weekStart: 'saturday',
      calendar: 'solar_hijri',
    });
    // Esfand 1404 ends 2026-03-20; Farvardin 1405 starts 2026-03-21 (Nowruz).
    expect(m.monthly.map((b) => [b.start, b.end])).toEqual([
      ['2026-02-20', '2026-03-20'],
      ['2026-03-21', '2026-04-20'],
    ]);
    expect(m.weekly[0]).toMatchObject({ start: '2026-03-14', end: '2026-03-20', partial: false });
    expect(m.monthly[0]).toMatchObject({ missed: 7, partial: true });
    expect(m.monthly[1]).toMatchObject({ missed: 4, open: 1 });
  });

  it.each([
    ['range ends before it starts', { range: { from: '2026-01-10', to: '2026-01-05' } }],
    ['range outside the engine window', { range: { from: '1999-12-31', to: '2026-01-05' } }],
    ['bad week start', { weekStart: 'friday' as never }],
    ['bad calendar', { calendar: 'julian' as never }],
    ['bad today', { today: '2026-02-30' }],
    ['bad history cap', { historyMaxDays: 0 }],
  ])('refuses %s', (_name, over) => {
    expect(() => computeMetrics({ ...DAILY, ...over })).toThrow(ScheduleInputError);
  });

  it('refuses a non-object input', () => {
    expect(() => computeMetrics(null as never)).toThrow(ScheduleInputError);
    expect(() => computeMetrics({ ...DAILY, range: null as never })).toThrow(ScheduleInputError);
  });
});
