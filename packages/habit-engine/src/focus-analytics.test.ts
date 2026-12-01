import { describe, expect, it } from 'vitest';
import {
  focusAnalytics,
  FocusAnalyticsInputError,
  type FocusAnalyticsInput,
  type FocusAnalyticsSegment,
} from './focus-analytics.js';
import { zonedInstant } from './reminders.js';

const TZ = 'Asia/Tehran';
const at = (date: string, time: string, timeZone = TZ) =>
  Date.parse(zonedInstant(date, time, timeZone));

function seg(
  id: string,
  start: [string, string],
  end: [string, string] | null,
  extra: Partial<FocusAnalyticsSegment> = {},
  timeZone = TZ,
): FocusAnalyticsSegment {
  return {
    id,
    kind: 'focus',
    status: end ? 'completed' : 'active',
    startedAt: at(start[0], start[1], timeZone),
    endedAt: end ? at(end[0], end[1], timeZone) : null,
    plannedMinutes: 25,
    actualSeconds: end ? 1500 : null,
    taskId: null,
    goalId: null,
    ...extra,
  };
}

/** The fixture of ADR-0050: a week in Tehran (+03:30) with every rule in play. */
export const FIXTURE: FocusAnalyticsSegment[] = [
  seg('s1', ['2030-03-04', '09:00'], ['2030-03-04', '09:25'], { taskId: 'T1', goalId: 'G1' }),
  // Paused 5 minutes: 30 minutes of wall time, 25 counted.
  seg('s2', ['2030-03-04', '10:00'], ['2030-03-04', '10:30'], { taskId: 'T1' }),
  // A break: never counted.
  seg('s3', ['2030-03-04', '09:25'], ['2030-03-04', '09:30'], {
    kind: 'short_break',
    plannedMinutes: 5,
    actualSeconds: 300,
  }),
  // Abandoned: a started block without time.
  seg('s4', ['2030-03-05', '14:00'], ['2030-03-05', '14:10'], {
    status: 'abandoned',
    actualSeconds: 600,
  }),
  // Crosses midnight: 10 minutes on the 6th, 20 on the 7th.
  seg('s5', ['2030-03-06', '23:50'], ['2030-03-07', '00:20'], {
    plannedMinutes: 30,
    actualSeconds: 1800,
    goalId: 'G2',
  }),
  // An hour of wall time for 50 counted minutes, half in each local hour.
  seg('s6', ['2030-03-08', '08:30'], ['2030-03-08', '09:30'], {
    plannedMinutes: 50,
    actualSeconds: 3000,
    taskId: 'T2',
  }),
  // The previous period.
  seg('s7', ['2030-03-01', '10:00'], ['2030-03-01', '10:25']),
  // Active: ignored (the API settles it first).
  seg('s8', ['2030-03-10', '11:00'], null),
  // Starts in the previous period, ends in the range: 20 minutes before, 10 after midnight.
  seg('s9', ['2030-03-03', '23:40'], ['2030-03-04', '00:10'], {
    plannedMinutes: 30,
    actualSeconds: 1800,
  }),
  seg('s10', ['2030-03-10', '07:00'], ['2030-03-10', '07:45'], {
    plannedMinutes: 45,
    actualSeconds: 2700,
    taskId: 'T2',
  }),
];

const BASE: FocusAnalyticsInput = {
  segments: FIXTURE,
  from: '2030-03-04',
  to: '2030-03-10',
  timeZone: TZ,
  weekStart: 'saturday',
  dailyTargetMinutes: 60,
  today: '2030-03-10',
};

describe('focusAnalytics — the ADR-0050 fixture', () => {
  const result = focusAnalytics(BASE);

  it('totals focus time of completed blocks, split by local day, breaks excluded', () => {
    expect(result.dayCount).toBe(7);
    expect(result.focusSeconds).toBe(11_100);
    expect(result.days.map((d) => [d.date, d.focusSeconds])).toEqual([
      ['2030-03-04', 3600],
      ['2030-03-05', 0],
      ['2030-03-06', 600],
      ['2030-03-07', 1200],
      ['2030-03-08', 3000],
      ['2030-03-09', 0],
      ['2030-03-10', 2700],
    ]);
    expect(result.activeDays).toBe(5);
    expect(result.dailyAverageSeconds).toBe(1586);
  });

  it('counts blocks on the day they started', () => {
    expect(result.days.map((d) => [d.completedBlocks, d.abandonedBlocks])).toEqual([
      [2, 0],
      [0, 1],
      [1, 0],
      [0, 0],
      [1, 0],
      [0, 0],
      [1, 0],
    ]);
    expect(result.completedBlocks).toBe(5);
    expect(result.abandonedBlocks).toBe(1);
    expect(result.startedBlocks).toBe(6);
    expect(result.completionPercent).toBe(83);
    expect(result.plannedSeconds).toBe(12_000);
    expect(result.completedSeconds).toBe(10_500);
    expect(result.averageBlockSeconds).toBe(2100);
  });

  it('tracks the daily target, streaks and the best day', () => {
    expect(result.days.map((d) => d.metTarget)).toEqual([
      true,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(result.target).toEqual({
      dailyTargetMinutes: 60,
      daysMet: 1,
      currentStreak: 0,
      longestStreak: 1,
    });
    expect(result.bestDay).toEqual({ date: '2030-03-04', focusSeconds: 3600 });
  });

  it('buckets weeks by the week start, clipped to the range', () => {
    expect(result.weeks).toEqual([
      { start: '2030-03-04', end: '2030-03-08', focusSeconds: 8400, completedBlocks: 4 },
      { start: '2030-03-09', end: '2030-03-10', focusSeconds: 2700, completedBlocks: 1 },
    ]);
    const monday = focusAnalytics({ ...BASE, weekStart: 'monday' });
    expect(monday.weeks).toEqual([
      { start: '2030-03-04', end: '2030-03-10', focusSeconds: 11_100, completedBlocks: 5 },
    ]);
  });

  it('spreads time over local hours (Tehran is +03:30)', () => {
    const expected = Array.from({ length: 24 }, () => 0);
    expected[0] = 1800;
    expected[7] = 2700;
    expected[8] = 1500;
    expected[9] = 3000;
    expected[10] = 1500;
    expected[23] = 600;
    expect(result.hours).toEqual(expected);
  });

  it('ranks linked tasks and goals by minutes in the range', () => {
    expect(result.topTasks).toEqual([
      { id: 'T2', focusSeconds: 5700, completedBlocks: 2 },
      { id: 'T1', focusSeconds: 3000, completedBlocks: 2 },
    ]);
    expect(result.topGoals).toEqual([
      { id: 'G2', focusSeconds: 1800, completedBlocks: 1 },
      { id: 'G1', focusSeconds: 1500, completedBlocks: 1 },
    ]);
  });

  it('compares with the equal-length period before', () => {
    expect(result.previous).toEqual({
      from: '2030-02-25',
      to: '2030-03-03',
      focusSeconds: 2700,
      completedBlocks: 2,
      abandonedBlocks: 0,
    });
    expect(result.trendPercent).toBe(311);
  });
});

describe('focusAnalytics — edge cases', () => {
  it('is empty and null-safe without segments', () => {
    const r = focusAnalytics({ ...BASE, segments: [] });
    expect(r.focusSeconds).toBe(0);
    expect(r.completionPercent).toBeNull();
    expect(r.averageBlockSeconds).toBeNull();
    expect(r.trendPercent).toBeNull();
    expect(r.bestDay).toBeNull();
    expect(r.topTasks).toEqual([]);
    expect(r.hours.every((h) => h === 0)).toBe(true);
    expect(r.days).toHaveLength(7);
  });

  it('keeps the current streak through an unfinished today', () => {
    const segments = ['2030-03-08', '2030-03-09'].map((date, i) =>
      seg(`m${i}`, [date, '08:00'], [date, '09:00'], { plannedMinutes: 60, actualSeconds: 3600 }),
    );
    const r = focusAnalytics({ ...BASE, segments });
    expect(r.target.currentStreak).toBe(2);
    expect(focusAnalytics({ ...BASE, segments, today: '2030-03-11' }).target.currentStreak).toBe(0);
    const met = [
      ...segments,
      seg('m2', ['2030-03-10', '08:00'], ['2030-03-10', '09:00'], {
        plannedMinutes: 60,
        actualSeconds: 3600,
      }),
    ];
    expect(focusAnalytics({ ...BASE, segments: met }).target.currentStreak).toBe(3);
  });

  it('has no met days without a target', () => {
    const r = focusAnalytics({ ...BASE, dailyTargetMinutes: 0 });
    expect(r.target.daysMet).toBe(0);
    expect(r.days.some((d) => d.metTarget)).toBe(false);
  });

  it('splits by local midnight across a DST change (New York, spring forward)', () => {
    const ny = 'America/New_York';
    // 2030-03-10 is the US spring-forward Sunday; a block from 23:30 on the 9th to 00:30.
    const s = seg(
      'd',
      ['2030-03-09', '23:30'],
      ['2030-03-10', '00:30'],
      { actualSeconds: 3600 },
      ny,
    );
    const r = focusAnalytics({
      ...BASE,
      timeZone: ny,
      segments: [s],
      from: '2030-03-09',
      to: '2030-03-10',
    });
    expect(r.days.map((d) => d.focusSeconds)).toEqual([1800, 1800]);
    expect(r.hours[23]).toBe(1800);
    expect(r.hours[0]).toBe(1800);
  });

  it('rejects bad input', () => {
    expect(() => focusAnalytics({ ...BASE, from: '2030-03-11' })).toThrow(FocusAnalyticsInputError);
    expect(() => focusAnalytics({ ...BASE, from: '2029-03-09' })).toThrow(/366/);
    expect(() => focusAnalytics({ ...BASE, timeZone: 'Mars/Base' })).toThrow(
      FocusAnalyticsInputError,
    );
    expect(() => focusAnalytics({ ...BASE, dailyTargetMinutes: 961 })).toThrow(
      FocusAnalyticsInputError,
    );
    expect(() =>
      focusAnalytics({
        ...BASE,
        segments: [{ ...FIXTURE[0]!, endedAt: (FIXTURE[0]!.startedAt as number) - 1 }],
      }),
    ).toThrow(FocusAnalyticsInputError);
  });

  it('accepts a full 366-day range', () => {
    const r = focusAnalytics({ ...BASE, from: '2029-03-10', to: '2030-03-10' });
    expect(r.dayCount).toBe(366);
    expect(r.focusSeconds).toBe(11_100 + 2700);
  });
});
