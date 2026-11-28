import type {
  HabitDayStatus,
  HabitPeriodStatus,
  HabitWeek,
  HabitWeekRow,
} from '@habit/shared-types';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import {
  habitWeekQueryParamsSchema,
  habitWeekRowSchema,
  habitWeekSchema,
} from './habit-week.schemas.js';
import { summarizeWeek } from './habit-week.service.js';

// Weekly matrix read (P3-07, ADR-0035): contract mirror and the week summary rule.
const day = (
  date: string,
  status: HabitDayStatus['status'],
  period: number | null = null,
): HabitDayStatus => ({
  date,
  status,
  timing: 'past',
  scheduleState: status === 'not_scheduled' ? 'off' : 'due',
  inactiveReason: null,
  pausedState: null,
  versionId: null,
  graceDays: 0,
  record: null,
  progress: null,
  openUntil: null,
  period,
});
const period = (over: Partial<HabitPeriodStatus>): HabitPeriodStatus => ({
  versionId: 'v',
  kind: 'week',
  start: '2026-11-23',
  end: '2026-11-29',
  totalDays: 7,
  coveredDays: 7,
  pausedDays: 0,
  activeDays: 7,
  timesPerPeriod: 3,
  required: 3,
  partial: false,
  skippedDays: 0,
  target: 3,
  completed: 0,
  remaining: 3,
  graceDays: 0,
  openUntil: '2026-11-29',
  status: 'in_progress',
  ...over,
});
const WEEK = { from: '2026-11-23', to: '2026-11-29' };
const dates = ['23', '24', '25', '26', '27', '28', '29'].map((d) => `2026-11-${d}`);

describe('weekly matrix contracts (P3-07)', () => {
  it('response schemas mirror @habit/shared-types', () => {
    expectTypeOf<z.output<typeof habitWeekSchema>>().toEqualTypeOf<HabitWeek>();
    expectTypeOf<z.output<typeof habitWeekRowSchema>>().toEqualTypeOf<HabitWeekRow>();
  });

  it('the query takes an optional date and category filter', () => {
    expect(habitWeekQueryParamsSchema.safeParse({}).success).toBe(true);
    expect(habitWeekQueryParamsSchema.safeParse({ start: '2026-11-28' }).success).toBe(true);
    expect(habitWeekQueryParamsSchema.safeParse({ categoryId: 'none' }).success).toBe(true);
    expect(habitWeekQueryParamsSchema.safeParse({ start: '2026-02-30' }).success).toBe(false);
    expect(habitWeekQueryParamsSchema.safeParse({ categoryId: 'x' }).success).toBe(false);
    expect(habitWeekQueryParamsSchema.safeParse({ extra: '1' }).success).toBe(false);
  });
});

describe('summarizeWeek', () => {
  it('counts scheduled days of day habits; skipped, paused and unscheduled are left out', () => {
    const statuses: HabitDayStatus['status'][] = [
      'completed',
      'missed',
      'skipped',
      'paused',
      'not_scheduled',
      'completed',
      'due',
    ];
    const row = { days: statuses.map((s, i) => day(dates[i]!, s)), periods: [] };
    expect(summarizeWeek([row], WEEK)).toEqual({ scheduled: 4, completed: 2, rate: 0.5 });
  });

  it('counts weekly frequency periods ending in the week with their targets, capped', () => {
    const over = {
      days: dates.map((d) => day(d, 'completed', 0)),
      periods: [period({ completed: 5, target: 3 })],
    };
    const monthly = {
      days: dates.map((d) => day(d, 'due', 0)),
      periods: [period({ kind: 'month', start: '2026-11-01', end: '2026-11-30', target: 10 })],
    };
    const earlier = {
      days: dates.map((d) => day(d, 'due', 0)),
      periods: [period({ end: '2026-11-22', target: 2, completed: 1 })],
    };
    expect(summarizeWeek([over, monthly, earlier], WEEK)).toEqual({
      scheduled: 3,
      completed: 3,
      rate: 1,
    });
  });

  it('is null-rated when nothing is scheduled', () => {
    expect(summarizeWeek([], WEEK)).toEqual({ scheduled: 0, completed: 0, rate: null });
  });
});
