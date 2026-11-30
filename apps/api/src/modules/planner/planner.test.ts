import { HttpStatus } from '@nestjs/common';
import {
  API_ERROR_CODES,
  PLANNER_BLOCK_KINDS,
  PLANNER_CONFLICT_TYPES,
  PLANNER_LIMITS,
  PLANNER_SUGGESTION_REASONS,
  PLANNER_SUGGESTION_UNFIT_REASONS,
  type PlannerAvailability,
  type PlannerBlock,
  type PlannerSuggestions,
  type PlannerSuggestionsApplied,
  type PlannerView,
} from '@habit/shared-types';
import {
  PLANNER_CONFLICT_KINDS,
  SUGGESTION_LIMITS,
  SUGGESTION_REASONS,
  SUGGESTION_UNFIT_REASONS,
} from '@habit/habit-engine';
import {
  PLANNER_BLOCK_KIND_VALUES,
  PLANNER_VALIDATION_LIMITS,
  plannerAvailabilityUpdateSchema,
  plannerBlockCreateSchema,
  plannerBlockUpdateSchema,
  plannerRangeQuerySchema,
  plannerSuggestionsApplySchema,
  plannerSuggestionsQuerySchema,
} from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import { toPlannerApiError } from './planner-api.errors.js';
import {
  plannerAvailabilitySchema,
  plannerBlockSchema,
  plannerSuggestionsAppliedSchema,
  plannerSuggestionsSchema,
  plannerViewSchema,
} from './planner.schemas.js';
import {
  localMinuteAt,
  PlannerNotFoundError,
  PlannerWriteError,
  toAvailability,
} from './planner.service.js';

const TASK = '0196f0d2-6b6a-7c3e-9a51-2f1f1c0b9a10';

describe('planner (P4-07, ADR-0045)', () => {
  it('response schemas mirror @habit/shared-types; value lists and caps agree', () => {
    expectTypeOf<z.output<typeof plannerBlockSchema>>().toEqualTypeOf<PlannerBlock>();
    expectTypeOf<z.output<typeof plannerAvailabilitySchema>>().toEqualTypeOf<PlannerAvailability>();
    expectTypeOf<z.output<typeof plannerViewSchema>>().toEqualTypeOf<PlannerView>();
    expect([...PLANNER_BLOCK_KIND_VALUES]).toEqual([...PLANNER_BLOCK_KINDS]);
    expect([...PLANNER_CONFLICT_KINDS]).toEqual([...PLANNER_CONFLICT_TYPES]);
    expect(PLANNER_VALIDATION_LIMITS.rangeMaxDays).toBe(PLANNER_LIMITS.rangeMaxDays);
    expect(PLANNER_VALIDATION_LIMITS.bufferMaxMinutes).toBe(PLANNER_LIMITS.bufferMaxMinutes);
    expect(PLANNER_VALIDATION_LIMITS.titleMaxLength).toBe(PLANNER_LIMITS.titleMaxLength);
  });

  it('validates blocks: times within the day, task links only on task blocks', () => {
    const base = { date: '2030-01-07', startMinute: 540, endMinute: 600 };
    expect(plannerBlockCreateSchema.safeParse({ ...base, taskId: TASK }).success).toBe(true);
    expect(plannerBlockCreateSchema.safeParse({ ...base }).success).toBe(false);
    expect(plannerBlockCreateSchema.safeParse({ ...base, kind: 'focus' }).success).toBe(false);
    expect(
      plannerBlockCreateSchema.safeParse({ ...base, kind: 'focus', title: 'Deep work' }).success,
    ).toBe(true);
    expect(
      plannerBlockCreateSchema.safeParse({ ...base, kind: 'break', title: 'x', taskId: TASK })
        .success,
    ).toBe(false);
    expect(
      plannerBlockCreateSchema.safeParse({ ...base, endMinute: 540, taskId: TASK }).success,
    ).toBe(false);
    expect(
      plannerBlockCreateSchema.safeParse({
        ...base,
        startMinute: 1380,
        endMinute: 1500,
        taskId: TASK,
      }).success,
    ).toBe(false);
    expect(
      plannerBlockCreateSchema.safeParse({ ...base, taskId: TASK, bufferAfterMinutes: 241 })
        .success,
    ).toBe(false);
    expect(plannerBlockUpdateSchema.safeParse({ expectedVersion: 2 }).success).toBe(false);
    expect(
      plannerBlockUpdateSchema.safeParse({ startMinute: 600, expectedVersion: 2 }).success,
    ).toBe(true);
  });

  it('validates ranges (≤ 14 days) and availability (all weekdays, both times or none)', () => {
    expect(
      plannerRangeQuerySchema.safeParse({ from: '2030-01-01', to: '2030-01-14' }).success,
    ).toBe(true);
    expect(
      plannerRangeQuerySchema.safeParse({ from: '2030-01-01', to: '2030-01-15' }).success,
    ).toBe(false);
    expect(
      plannerRangeQuerySchema.safeParse({ from: '2030-01-02', to: '2030-01-01' }).success,
    ).toBe(false);
    const days = [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
      weekday,
      startMinute: 540,
      endMinute: 1020,
    }));
    expect(plannerAvailabilityUpdateSchema.safeParse({ days }).success).toBe(true);
    expect(
      plannerAvailabilityUpdateSchema.safeParse({
        days: days.map((d, i) => (i === 0 ? { ...d, weekday: 2 } : d)),
      }).success,
    ).toBe(false);
    expect(
      plannerAvailabilityUpdateSchema.safeParse({
        days: days.map((d, i) => (i === 0 ? { ...d, endMinute: null } : d)),
      }).success,
    ).toBe(false);
  });

  it('answers the defaults until hours are saved; a missing saved weekday is off', () => {
    expect(toAvailability([])).toEqual({
      isDefault: true,
      days: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
        weekday,
        startMinute: 540,
        endMinute: 1020,
      })),
    });
    const saved = toAvailability([{ weekday: 2, startMinute: 600, endMinute: 660 }]);
    expect(saved.isDefault).toBe(false);
    expect(saved.days[0]).toEqual({ weekday: 1, startMinute: null, endMinute: null });
    expect(saved.days[1]).toEqual({ weekday: 2, startMinute: 600, endMinute: 660 });
  });

  it('maps domain errors onto the envelope with known codes', () => {
    const notFound = toPlannerApiError(new PlannerNotFoundError('task')) as ApiException;
    expect(notFound.getStatus()).toBe(HttpStatus.NOT_FOUND);
    for (const code of [
      'VERSION_CONFLICT',
      'TASK_ARCHIVED',
      'CONFLICT',
      'SUGGESTION_CONFLICT',
    ] as const) {
      const mapped = toPlannerApiError(new PlannerWriteError(code, 'x')) as ApiException;
      expect(mapped.getStatus()).toBe(HttpStatus.CONFLICT);
      expect(API_ERROR_CODES).toContain(code);
    }
    const invalid = toPlannerApiError(new PlannerWriteError('INVALID_INPUT', 'x')) as ApiException;
    expect(invalid.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    const other = new Error('boom');
    expect(toPlannerApiError(other)).toBe(other);
  });

  it('suggestion contracts mirror shared-types and the engine (P4-10, ADR-0048)', () => {
    expectTypeOf<z.output<typeof plannerSuggestionsSchema>>().toEqualTypeOf<PlannerSuggestions>();
    expectTypeOf<
      z.output<typeof plannerSuggestionsAppliedSchema>
    >().toEqualTypeOf<PlannerSuggestionsApplied>();
    expect([...SUGGESTION_REASONS]).toEqual([...PLANNER_SUGGESTION_REASONS]);
    expect([...SUGGESTION_UNFIT_REASONS]).toEqual([...PLANNER_SUGGESTION_UNFIT_REASONS]);
    expect(SUGGESTION_LIMITS.maxBlocksPerDay).toBe(PLANNER_LIMITS.blocksPerDayMax);
  });

  it('validates the suggestion date and the confirmed blocks', () => {
    expect(plannerSuggestionsQuerySchema.safeParse({ date: '2030-01-07' }).success).toBe(true);
    expect(plannerSuggestionsQuerySchema.safeParse({ date: '2030-1-7' }).success).toBe(false);
    const block = { taskId: TASK, startMinute: 540, endMinute: 600 };
    const ok = plannerSuggestionsApplySchema.safeParse({ date: '2030-01-07', blocks: [block] });
    expect(ok.success && ok.data.blocks[0]).toEqual({
      ...block,
      bufferBeforeMinutes: 0,
      bufferAfterMinutes: 0,
    });
    for (const blocks of [
      [],
      [{ ...block, startMinute: 545 }],
      [{ ...block, endMinute: 540 }],
      [block, { ...block, startMinute: 660, endMinute: 690 }],
      [{ ...block, bufferAfterMinutes: 241 }],
    ]) {
      expect(plannerSuggestionsApplySchema.safeParse({ date: '2030-01-07', blocks }).success).toBe(
        false,
      );
    }
  });

  it('reads the local minute of an instant in a time zone', () => {
    const at = new Date('2030-01-07T06:45:00Z');
    expect(localMinuteAt(at, 'UTC')).toBe(405);
    expect(localMinuteAt(at, 'Asia/Tehran')).toBe(615);
    expect(localMinuteAt(new Date('2030-01-07T00:00:00Z'), 'UTC')).toBe(0);
  });
});
