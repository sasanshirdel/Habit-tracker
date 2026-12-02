import { describe, expect, it } from 'vitest';
import {
  emptySections,
  heatLevel,
  heatmapCounts,
  heatmapQuery,
  isValidRange,
  pooledRate,
  summarize,
  summaryQuery,
  trendPoints,
  trendQuery,
  weekdayOrder,
  weekdayRows,
} from './dashboard';
import { metricsResponse } from './test-fixtures';

// Backlog P6-02 (ADR-0056): the dashboard's queries and its merge of per-period registry values.

const W1 = { start: '2029-12-31', end: '2030-01-06' };
const W2 = { start: '2030-01-07', end: '2030-01-13' };

describe('dashboard queries', () => {
  it('reads the period containing today, or the custom range in whole weeks', () => {
    expect(summaryQuery({ mode: 'week' }, '2030-01-09')).toEqual({
      period: 'week',
      from: '2030-01-09',
      to: '2030-01-09',
    });
    expect(summaryQuery({ mode: 'month' }, '2030-01-09').period).toBe('month');
    expect(summaryQuery({ mode: 'custom', from: '2029-12-01', to: '2030-01-09' }, 'x')).toEqual({
      period: 'week',
      from: '2029-12-01',
      to: '2030-01-09',
    });
  });

  it('trend: 30 days / 12 whole weeks / 12 whole months to today, or the custom range', () => {
    const monday = { weekStart: 'monday', calendar: 'gregorian' } as const;
    expect(trendQuery({ mode: 'week' }, 'day', '2030-01-30', monday)).toMatchObject({
      period: 'day',
      from: '2030-01-01',
      to: '2030-01-30',
    });
    // 2030-03-27 is a Wednesday: its week starts on Monday the 25th; 11 weeks earlier.
    expect(trendQuery({ mode: 'month' }, 'week', '2030-03-27', monday).from).toBe('2030-01-07');
    expect(trendQuery({ mode: 'week' }, 'month', '2030-03-27', monday).from).toBe('2029-04-01');
    // Solar Hijri months: 2030-02-25 is in Esfand 1408, so twelve months start on 1 Farvardin 1408.
    expect(
      trendQuery({ mode: 'week' }, 'month', '2030-02-25', {
        weekStart: 'saturday',
        calendar: 'solar_hijri',
      }).from,
    ).toBe('2029-03-20');
    expect(
      trendQuery({ mode: 'custom', from: '2030-01-01', to: '2030-02-01' }, 'month', 'x', monday),
    ).toMatchObject({ period: 'month', from: '2030-01-01', to: '2030-02-01' });
  });

  it('heatmap: the last N weeks to today', () => {
    expect(heatmapQuery({ mode: 'week' }, '2030-01-09', 2)).toMatchObject({
      ids: 'habits.heatmap',
      from: '2029-12-27',
      to: '2030-01-09',
    });
  });

  it('a custom range is 1..366 days, in order', () => {
    expect(isValidRange('2030-01-01', '2030-01-01')).toBe(true);
    expect(isValidRange('2030-01-01', '2031-01-01')).toBe(true);
    expect(isValidRange('2030-01-01', '2031-01-02')).toBe(false);
    expect(isValidRange('2030-01-02', '2030-01-01')).toBe(false);
    expect(isValidRange('', '2030-01-01')).toBe(false);
  });
});

describe('summarize', () => {
  const values = {
    'habits.active': [3, 4],
    'habits.completed': [6, 2],
    'habits.missed': [2, 2],
    'habits.skipped': [1, 0],
    'habits.completion_rate': [0.75, 0.5],
    'habits.consistency': [0.7, 0.4],
    'habits.current_streak': [
      { day: 3, period: null },
      { day: 5, period: 1 },
    ],
    'habits.longest_streak': [
      { day: 9, period: 2 },
      { day: 9, period: 2 },
    ],
    'goals.active': [2, 1],
    'goals.completed': [0, 1],
    'goals.progress_average': [0.25, 0.5],
    'goals.on_track': [1, 1],
    'goals.off_track': [1, 0],
    'tasks.completed': [4, 3],
    'tasks.overdue': [2, 1],
    'tasks.on_time_rate': [0.5, 1],
    'focus.time': [1500, 3000],
    'focus.sessions': [1, 2],
  };

  it('a single period: the registry values as they are', () => {
    const one = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, [v[1]]]));
    const s = summarize(metricsResponse('week', [W2], one));
    expect(s.merged).toBe(false);
    expect(s.habits).toMatchObject({ active: 4, completed: 2, completionRate: 0.5 });
    expect(s.habits.consistency).toBe(0.4);
    expect(s.tasks.onTimeRate).toBe(1);
    expect([s.start, s.end]).toEqual([W2.start, W2.end]);
  });

  it('several periods: sums, the pooled rate, "as of" the last period; no merged means', () => {
    const s = summarize(metricsResponse('week', [W1, W2], values));
    expect(s.merged).toBe(true);
    expect(s.habits.completed).toBe(8);
    expect(s.habits.missed).toBe(4);
    expect(s.habits.skipped).toBe(1);
    expect(s.habits.completionRate).toBeCloseTo(8 / 12);
    expect(s.habits.consistency).toBeNull();
    expect(s.habits.active).toBe(4);
    expect(s.habits.currentStreak).toEqual({ day: 5, period: 1 });
    expect(s.goals).toEqual({
      active: 1,
      completed: 1,
      progressAverage: 0.5,
      onTrack: 1,
      offTrack: 0,
    });
    expect(s.tasks).toEqual({ completed: 7, overdue: 1, onTimeRate: null });
    expect(s.focus).toEqual({ seconds: 4500, sessions: 3 });
    expect([s.start, s.end]).toEqual([W1.start, W2.end]);
  });

  it('a new account: every section empty', () => {
    const s = summarize(metricsResponse('week', [W2], {}));
    expect(emptySections(s)).toEqual({ habits: true, goals: true, tasks: true, focus: true });
    expect(s.habits.completionRate).toBe(0);
  });

  it('pooled rate is null when nothing was judged', () => {
    expect(pooledRate(0, 0)).toBeNull();
    expect(pooledRate(1, 3)).toBe(0.25);
  });
});

describe('weekday comparison, heatmap and trend', () => {
  const cell = (completed: number, missed: number) => ({
    completed,
    missed,
    rate: completed + missed ? completed / (completed + missed) : null,
  });

  it('weekdays follow the week start', () => {
    expect(weekdayOrder('monday')).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(weekdayOrder('saturday')).toEqual([6, 7, 1, 2, 3, 4, 5]);
    expect(weekdayOrder('sunday')).toEqual([7, 1, 2, 3, 4, 5, 6]);
  });

  it('sums completed / missed per weekday over the periods and pools the rate', () => {
    const r = metricsResponse(
      'week',
      [W1, W2],
      { 'habits.weekday_completion': [{ '1': cell(1, 1) }, { '1': cell(2, 0), '6': cell(0, 1) }] },
      { weekStart: 'saturday' },
    );
    const rows = weekdayRows(r);
    expect(rows.map((x) => x.weekday)).toEqual([6, 7, 1, 2, 3, 4, 5]);
    expect(rows[0]).toEqual({ weekday: 6, completed: 0, missed: 1, rate: 0 });
    expect(rows[2]).toEqual({ weekday: 1, completed: 3, missed: 1, rate: 0.75 });
    expect(rows[1]!.rate).toBeNull();
  });

  it('unites heatmap dates and stops at today', () => {
    const r = metricsResponse('week', [W1, W2], {
      'habits.heatmap': [{ '2030-01-01': 2 }, { '2030-01-08': 1, '2030-01-09': 0 }],
    });
    const h = heatmapCounts(r);
    expect(h.from).toBe(W1.start);
    expect(h.to).toBe('2030-01-09');
    expect([...h.counts.entries()]).toEqual([
      ['2030-01-01', 2],
      ['2030-01-08', 1],
      ['2030-01-09', 0],
    ]);
  });

  it('heat levels scale to the busiest day; 0 only for nothing', () => {
    expect(heatLevel(0, 5)).toBe(0);
    expect(heatLevel(1, 8)).toBe(1);
    expect(heatLevel(5, 5)).toBe(4);
    expect(heatLevel(3, 0)).toBe(0);
  });

  it('trend points pair the rate with its counts', () => {
    const r = metricsResponse('week', [W1, W2], {
      'habits.completion_rate': [null, 0.5],
      'habits.completed': [0, 1],
      'habits.missed': [0, 1],
    });
    expect(trendPoints(r)).toEqual([
      { ...W1, rate: null, completed: 0, missed: 0 },
      { ...W2, rate: 0.5, completed: 1, missed: 1 },
    ]);
  });
});
