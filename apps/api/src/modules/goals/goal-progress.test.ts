import { HttpStatus } from '@nestjs/common';
import {
  API_ERROR_CODES,
  GOAL_MILESTONE_MAX,
  GOAL_PROGRESS_ENTRY_KINDS,
  GOAL_PROGRESS_ENTRY_MAX,
  type GoalMilestone,
  type GoalProgress,
  type GoalProgressEntry,
  type GoalProgressPoint,
  type GoalProgressSummary,
} from '@habit/shared-types';
import {
  GOAL_PROGRESS_ENTRY_KIND_VALUES,
  GOAL_PROGRESS_LIMITS,
  goalMilestoneOrderSchema,
  goalMilestoneUpdateSchema,
  goalProgressEntryCreateSchema,
} from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import {
  amountFraction,
  countingEntries,
  currentAmount,
  milestoneAmountReached,
  progressSeries,
  summarizeProgress,
  wholePercent,
  type ProgressEntryFact,
} from './goal-progress.js';
import { GoalChildNotFoundError } from './goal-progress.service.js';
import { GoalWriteError } from './goal.service.js';
import { toGoalsApiError } from './goals-api.errors.js';
import {
  goalMilestoneSchema,
  goalProgressEntrySchema,
  goalProgressPointSchema,
  goalProgressSchema,
  goalProgressSummarySchema,
} from './goals.schemas.js';

let seq = 0;
const record = (amount: number, date: string, id = `r${++seq}`): ProgressEntryFact => ({
  id,
  kind: 'record',
  amount,
  date,
  replacesId: null,
});
const correction = (
  replacesId: string,
  amount: number,
  date: string,
  id = `c${++seq}`,
): ProgressEntryFact => ({ id, kind: 'correction', amount, date, replacesId });
const voiding = (replacesId: string, date: string, id = `v${++seq}`): ProgressEntryFact => ({
  id,
  kind: 'void',
  amount: null,
  date,
  replacesId,
});

describe('goal progress (P4-02, ADR-0041)', () => {
  it('response schemas mirror @habit/shared-types; value lists and limits agree', () => {
    expectTypeOf<z.output<typeof goalMilestoneSchema>>().toEqualTypeOf<GoalMilestone>();
    expectTypeOf<z.output<typeof goalProgressEntrySchema>>().toEqualTypeOf<GoalProgressEntry>();
    expectTypeOf<z.output<typeof goalProgressSummarySchema>>().toEqualTypeOf<GoalProgressSummary>();
    expectTypeOf<z.output<typeof goalProgressPointSchema>>().toEqualTypeOf<GoalProgressPoint>();
    expectTypeOf<z.output<typeof goalProgressSchema>>().toEqualTypeOf<GoalProgress>();
    expect([...GOAL_PROGRESS_ENTRY_KIND_VALUES]).toEqual([...GOAL_PROGRESS_ENTRY_KINDS]);
    expect(GOAL_PROGRESS_LIMITS.milestoneMax).toBe(GOAL_MILESTONE_MAX);
    expect(GOAL_PROGRESS_LIMITS.progressEntryMax).toBe(GOAL_PROGRESS_ENTRY_MAX);
  });

  it('sums the counting entries exactly (thousandths), setbacks included', () => {
    expect(currentAmount([])).toBe(0);
    expect(currentAmount([record(0.1, '2026-11-01'), record(0.2, '2026-11-02')])).toBe(0.3);
    expect(currentAmount([record(5, '2026-11-01'), record(-1.5, '2026-11-02')])).toBe(3.5);
    expect(
      currentAmount([record(999_999_999_999.999, '2026-11-01'), record(0.001, '2026-11-01')]),
    ).toBe(1_000_000_000_000);
  });

  it('a correction replaces the earlier entry; a void cancels it; chains follow the last one', () => {
    const a = record(10, '2026-11-01', 'a');
    const b = record(4, '2026-11-02', 'b');
    const fixA = correction('a', 12, '2026-11-01', 'fixA');
    const voidB = voiding('b', '2026-11-02', 'voidB');
    expect(currentAmount([a, b])).toBe(14);
    expect(currentAmount([a, b, fixA])).toBe(16);
    expect(currentAmount([a, b, fixA, voidB])).toBe(12);
    // Correcting the correction: only the newest one counts.
    const fixFixA = correction('fixA', 11, '2026-11-03', 'fixFixA');
    expect(countingEntries([a, b, fixA, voidB, fixFixA]).map((e) => e.id)).toEqual(['fixFixA']);
    expect(currentAmount([a, b, fixA, voidB, fixFixA])).toBe(11);
    // Order of the input does not matter.
    expect(currentAmount([fixFixA, voidB, fixA, b, a])).toBe(11);
  });

  it('the series is cumulative per date, oldest first, and moves with corrections', () => {
    const entries = [
      record(3, '2026-11-03', 'x'),
      record(1, '2026-11-01'),
      record(2, '2026-11-01'),
      record(-1, '2026-11-05'),
    ];
    expect(progressSeries(entries)).toEqual([
      { date: '2026-11-01', total: 3 },
      { date: '2026-11-03', total: 6 },
      { date: '2026-11-05', total: 5 },
    ]);
    // A correction can move an amount to another date; a void takes the date out.
    expect(progressSeries([...entries, correction('x', 4, '2026-11-02')])).toEqual([
      { date: '2026-11-01', total: 3 },
      { date: '2026-11-02', total: 7 },
      { date: '2026-11-05', total: 6 },
    ]);
    expect(
      progressSeries([record(1, '2026-11-01', 'only'), voiding('only', '2026-11-01')]),
    ).toEqual([]);
  });

  it('fraction is clamped to 0..1; a zero target is reached by zero; percent rounds down', () => {
    expect(amountFraction(5, 10)).toBe(0.5);
    expect(amountFraction(15, 10)).toBe(1);
    expect(amountFraction(-3, 10)).toBe(0);
    expect(amountFraction(0, 0)).toBe(1);
    expect(amountFraction(-1, 0)).toBe(0);
    expect(amountFraction(0.3, 0.9)).toBeCloseTo(1 / 3, 12);
    expect(wholePercent(0.999)).toBe(99);
    expect(wholePercent(0.29)).toBe(29);
    expect(wholePercent(0.57)).toBe(57);
    expect(wholePercent(1)).toBe(100);
    expect(wholePercent(0)).toBe(0);
  });

  it('summary: amount goals by entries, others by milestones, else none', () => {
    const entries = [record(30, '2026-11-01', 'p'), record(20, '2026-11-02')];
    const amount = summarizeProgress({ targetValue: 200, targetUnit: 'km' }, entries, [
      { done: true },
      { done: false },
    ]);
    expect(amount).toEqual({
      measure: 'amount',
      current: 50,
      target: 200,
      unit: 'km',
      fraction: 0.25,
      percent: 25,
      reached: false,
      milestonesDone: 1,
      milestonesTotal: 2,
      countingEntries: 2,
    });
    const reached = summarizeProgress({ targetValue: 50, targetUnit: null }, entries, []);
    expect(reached).toMatchObject({ measure: 'amount', reached: true, percent: 100, unit: null });
    const milestones = summarizeProgress({ targetValue: null, targetUnit: null }, entries, [
      { done: true },
      { done: true },
      { done: false },
    ]);
    expect(milestones).toMatchObject({
      measure: 'milestones',
      current: null,
      fraction: 2 / 3,
      percent: 66,
      reached: false,
      countingEntries: 2,
    });
    expect(
      summarizeProgress({ targetValue: null, targetUnit: null }, [], [{ done: true }]),
    ).toMatchObject({ measure: 'milestones', percent: 100, reached: true });
    expect(summarizeProgress({ targetValue: null, targetUnit: null }, [], [])).toMatchObject({
      measure: 'none',
      fraction: null,
      percent: null,
      reached: false,
    });
  });

  it('milestone amounts are reached by the cumulative amount', () => {
    expect(milestoneAmountReached(10, null)).toBeNull();
    expect(milestoneAmountReached(null, 5)).toBe(false);
    expect(milestoneAmountReached(4.999, 5)).toBe(false);
    expect(milestoneAmountReached(5, 5)).toBe(true);
  });

  it('input rules: entry kinds, non-zero amounts, three decimals, unique milestone order', () => {
    const id = '0190a0a0-0000-7000-8000-000000000001';
    expect(goalProgressEntryCreateSchema.parse({ kind: 'record', amount: 2.5 })).toEqual({
      kind: 'record',
      amount: 2.5,
      note: null,
    });
    expect(goalProgressEntryCreateSchema.safeParse({ kind: 'record', amount: 0 }).success).toBe(
      false,
    );
    expect(
      goalProgressEntryCreateSchema.safeParse({ kind: 'record', amount: 1.0001 }).success,
    ).toBe(false);
    expect(goalProgressEntryCreateSchema.safeParse({ kind: 'correction', amount: 1 }).success).toBe(
      false,
    );
    expect(
      goalProgressEntryCreateSchema.safeParse({ kind: 'void', replacesId: id, amount: 1 }).success,
    ).toBe(false);
    expect(goalProgressEntryCreateSchema.parse({ kind: 'void', replacesId: id })).toMatchObject({
      kind: 'void',
      replacesId: id,
    });
    expect(goalMilestoneUpdateSchema.safeParse({ expectedVersion: 2 }).success).toBe(false);
    expect(
      goalMilestoneOrderSchema.safeParse({ milestoneIds: [id, id.toUpperCase()] }).success,
    ).toBe(false);
  });

  it('maps the new errors: 404 for a child, 422 for a future date, 409 for the rest', () => {
    for (const code of ['GOAL_NOT_MEASURABLE', 'PROGRESS_ENTRY_REPLACED'] as const) {
      expect(API_ERROR_CODES).toContain(code);
      const mapped = toGoalsApiError(new GoalWriteError(code, 'x')) as ApiException;
      expect(mapped.getStatus()).toBe(HttpStatus.CONFLICT);
      expect(mapped.code).toBe(code);
    }
    const future = toGoalsApiError(new GoalWriteError('DATE_IN_FUTURE', 'x')) as ApiException;
    expect(future.getStatus()).toBe(HttpStatus.UNPROCESSABLE_ENTITY);
    const missing = toGoalsApiError(new GoalChildNotFoundError('milestone')) as ApiException;
    expect(missing.getStatus()).toBe(HttpStatus.NOT_FOUND);
    expect(missing.code).toBe('NOT_FOUND');
  });
});
