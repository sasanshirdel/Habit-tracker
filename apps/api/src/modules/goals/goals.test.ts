import { HttpStatus } from '@nestjs/common';
import {
  API_ERROR_CODES,
  GOAL_DELETED_RESTORE_DAYS,
  GOAL_LIST_STATES,
  GOAL_PRIORITIES,
  GOAL_SORTS,
  GOAL_STATUSES,
  GOAL_TYPES,
  type Goal,
  type GoalList,
} from '@habit/shared-types';
import {
  GOAL_LIST_STATE_VALUES,
  GOAL_PRIORITY_VALUES,
  GOAL_SORT_VALUES,
  GOAL_STATUS_VALUES,
  GOAL_TYPE_VALUES,
} from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import { Prisma } from '../../generated/prisma/client.js';
import { toGoal } from './goal-mappers.js';
import { GOAL_PURGE_SCHEDULE, GOAL_SCHEDULES } from './goal-purge.js';
import { applyStatus } from './goal-rules.js';
import {
  GOAL_DELETED_RESTORE_MS,
  GoalCategoryNotFoundError,
  GoalNotFoundError,
  GoalWriteError,
} from './goal.service.js';
import { toGoalsApiError } from './goals-api.errors.js';
import { goalListSchema, goalSchema } from './goals.schemas.js';

describe('goals (P4-01, ADR-0039)', () => {
  it('response schemas mirror @habit/shared-types; value lists agree', () => {
    expectTypeOf<z.output<typeof goalSchema>>().toEqualTypeOf<Goal>();
    expectTypeOf<z.output<typeof goalListSchema>>().toEqualTypeOf<GoalList>();
    expect([...GOAL_TYPE_VALUES]).toEqual([...GOAL_TYPES]);
    expect([...GOAL_PRIORITY_VALUES]).toEqual([...GOAL_PRIORITIES]);
    expect([...GOAL_STATUS_VALUES]).toEqual([...GOAL_STATUSES]);
    expect([...GOAL_LIST_STATE_VALUES]).toEqual([...GOAL_LIST_STATES]);
    expect([...GOAL_SORT_VALUES]).toEqual([...GOAL_SORTS]);
  });

  it('status rules: completedAt follows completed; every transition allowed; same status is a no-op', () => {
    const now = new Date('2026-11-30T10:00:00Z');
    const earlier = new Date('2026-11-01T10:00:00Z');
    for (const from of GOAL_STATUSES) {
      for (const to of GOAL_STATUSES) {
        const before = { status: from, completedAt: from === 'completed' ? earlier : null };
        const after = applyStatus(before, to, now);
        expect(after.status).toBe(to);
        if (from === to) expect(after).toBe(before);
        else expect(after.completedAt).toEqual(to === 'completed' ? now : null);
      }
    }
  });

  it('maps rows: decimals to numbers, dates to local ISO, private visibility', () => {
    const row = {
      id: '0196f0d2-6b6a-7c3e-9a51-2f1f1c0b9a10',
      userId: '0196f0d2-6b6a-7c3e-9a51-2f1f1c0b9a11',
      categoryId: null,
      type: 'numeric',
      customType: null,
      title: 'Save',
      description: null,
      successCriteria: '10k in savings',
      targetValue: new Prisma.Decimal('10000.500'),
      targetUnit: 'USD',
      startDate: new Date('2026-11-30T00:00:00Z'),
      targetDate: new Date('2027-03-20T00:00:00Z'),
      priority: 'high',
      status: 'in_progress',
      visibility: 'private',
      completedAt: null,
      version: 3,
      archivedAt: null,
      deletedAt: null,
      createdAt: new Date('2026-11-30T06:00:00Z'),
      updatedAt: new Date('2026-11-30T07:00:00Z'),
    } as const;
    expect(toGoal(row as never)).toMatchObject({
      targetValue: 10000.5,
      startDate: '2026-11-30',
      targetDate: '2027-03-20',
      visibility: 'private',
      createdAt: '2026-11-30T06:00:00.000Z',
    });
  });

  it('maps domain errors onto the envelope', () => {
    const notFound = toGoalsApiError(new GoalNotFoundError()) as ApiException;
    expect([notFound.getStatus(), notFound.code]).toEqual([HttpStatus.NOT_FOUND, 'NOT_FOUND']);
    const category = toGoalsApiError(new GoalCategoryNotFoundError()) as ApiException;
    expect(category.getStatus()).toBe(HttpStatus.NOT_FOUND);
    const archived = toGoalsApiError(new GoalWriteError('GOAL_ARCHIVED', 'x')) as ApiException;
    expect([archived.getStatus(), archived.code]).toEqual([HttpStatus.CONFLICT, 'GOAL_ARCHIVED']);
    const conflict = toGoalsApiError(
      new GoalWriteError('VERSION_CONFLICT', 'x', { currentVersion: 4 }),
    ) as ApiException;
    expect([conflict.getStatus(), conflict.code]).toEqual([
      HttpStatus.CONFLICT,
      'VERSION_CONFLICT',
    ]);
    const invalid = toGoalsApiError(
      new GoalWriteError('INVALID_INPUT', 'x', { issues: [] }),
    ) as ApiException;
    expect([invalid.getStatus(), invalid.code]).toEqual([
      HttpStatus.BAD_REQUEST,
      'VALIDATION_FAILED',
    ]);
    const other = new Error('boom');
    expect(toGoalsApiError(other)).toBe(other);
    expect(API_ERROR_CODES).toContain('GOAL_ARCHIVED');
  });

  it('purge: 30-day window, daily schedule', () => {
    expect(GOAL_DELETED_RESTORE_DAYS).toBe(30);
    expect(GOAL_DELETED_RESTORE_MS).toBe(30 * 86_400_000);
    expect(GOAL_SCHEDULES).toEqual([GOAL_PURGE_SCHEDULE]);
    expect(GOAL_PURGE_SCHEDULE).toMatchObject({
      id: 'goals.deleted-purge-daily',
      cron: '50 23 * * *',
    });
  });
});
