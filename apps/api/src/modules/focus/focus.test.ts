import { HttpStatus } from '@nestjs/common';
import {
  API_ERROR_CODES,
  FOCUS_ANALYTICS_RANGES,
  FOCUS_KINDS,
  FOCUS_LIMITS,
  FOCUS_SETTINGS_LIMITS,
  FOCUS_STATUSES,
  type FocusAnalyticsReport,
  type FocusSession,
  type FocusSessionList,
  type FocusSettings,
  type FocusState,
} from '@habit/shared-types';
import {
  FOCUS_ANALYTICS_LIMITS,
  FOCUS_KINDS as ENGINE_FOCUS_KINDS,
  FOCUS_LIMITS as ENGINE_FOCUS_LIMITS,
  FOCUS_STATUSES as ENGINE_FOCUS_STATUSES,
} from '@habit/habit-engine';
import {
  FOCUS_ANALYTICS_MAX_DAYS,
  FOCUS_ANALYTICS_RANGE_VALUES,
  focusAnalyticsQuerySchema,
  FOCUS_KIND_VALUES,
  FOCUS_VALIDATION_LIMITS,
  focusCompleteSchema,
  focusExtendSchema,
  focusHistoryQuerySchema,
  focusSettingsSaveSchema,
  focusStartSchema,
} from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import { toFocusApiError } from './focus-api.errors.js';
import {
  focusAnalyticsSchema,
  focusSessionListSchema,
  focusSessionSchema,
  focusSettingsSchema,
  focusStateSchema,
} from './focus.schemas.js';
import { FocusNotFoundError, FocusWriteError, toFocusSettings } from './focus.service.js';

const UUID = '0190a0b0-0000-7000-8000-000000000001';

describe('focus (P5-01, ADR-0049)', () => {
  it('response schemas mirror @habit/shared-types; value lists and caps agree', () => {
    expectTypeOf<z.output<typeof focusSessionSchema>>().toEqualTypeOf<FocusSession>();
    expectTypeOf<z.output<typeof focusSettingsSchema>>().toEqualTypeOf<FocusSettings>();
    expectTypeOf<z.output<typeof focusStateSchema>>().toEqualTypeOf<FocusState>();
    expectTypeOf<z.output<typeof focusSessionListSchema>>().toEqualTypeOf<FocusSessionList>();
    expect([...FOCUS_KIND_VALUES]).toEqual([...FOCUS_KINDS]);
    expect([...ENGINE_FOCUS_KINDS]).toEqual([...FOCUS_KINDS]);
    expect([...ENGINE_FOCUS_STATUSES]).toEqual([...FOCUS_STATUSES]);
    expect(FOCUS_VALIDATION_LIMITS).toEqual(FOCUS_SETTINGS_LIMITS);
    for (const key of Object.keys(
      FOCUS_SETTINGS_LIMITS,
    ) as (keyof typeof FOCUS_SETTINGS_LIMITS)[]) {
      expect(ENGINE_FOCUS_LIMITS[key]).toEqual(FOCUS_SETTINGS_LIMITS[key]);
    }
    expect(ENGINE_FOCUS_LIMITS.maxPlannedMinutes).toBe(FOCUS_LIMITS.maxPlannedMinutes);
    expect(ENGINE_FOCUS_LIMITS.extendMinutes).toEqual({
      min: FOCUS_LIMITS.extendMinMinutes,
      max: FOCUS_LIMITS.extendMaxMinutes,
    });
    expect(ENGINE_FOCUS_LIMITS.staleAfterMs).toBe(FOCUS_LIMITS.staleAfterHours * 3_600_000);
  });

  it('defaults to 25 / 5 / 15 minutes, a long break every 4, version 0', () => {
    expect(toFocusSettings(null)).toEqual({
      focusMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      longBreakEvery: 4,
      dailyTargetMinutes: 120,
      autoStartBreaks: true,
      soundEnabled: true,
      version: 0,
      updatedAt: null,
    });
  });

  it('validates settings within bounds', () => {
    const base = {
      focusMinutes: 25,
      shortBreakMinutes: 5,
      longBreakMinutes: 15,
      longBreakEvery: 4,
      dailyTargetMinutes: 0,
      autoStartBreaks: false,
      soundEnabled: false,
    };
    expect(focusSettingsSaveSchema.safeParse(base).success).toBe(true);
    expect(focusSettingsSaveSchema.safeParse({ ...base, expectedVersion: 0 }).success).toBe(true);
    for (const bad of [
      { focusMinutes: 4 },
      { focusMinutes: 121 },
      { shortBreakMinutes: 0 },
      { longBreakMinutes: 61 },
      { longBreakEvery: 1 },
      { dailyTargetMinutes: 961 },
      { focusMinutes: 25.5 },
      { extra: true },
    ]) {
      expect(focusSettingsSaveSchema.safeParse({ ...base, ...bad }).success).toBe(false);
    }
  });

  it('validates a start: kind bounds, links only on focus blocks, never elapsed time', () => {
    expect(focusStartSchema.parse({}).kind).toBe('focus');
    expect(focusStartSchema.safeParse({ plannedMinutes: 4 }).success).toBe(false);
    expect(focusStartSchema.safeParse({ plannedMinutes: 120 }).success).toBe(true);
    expect(focusStartSchema.safeParse({ kind: 'short_break', plannedMinutes: 61 }).success).toBe(
      false,
    );
    expect(focusStartSchema.safeParse({ kind: 'long_break', plannedMinutes: 1 }).success).toBe(
      true,
    );
    expect(focusStartSchema.safeParse({ kind: 'short_break', taskId: UUID }).success).toBe(false);
    expect(focusStartSchema.safeParse({ kind: 'focus', goalId: UUID, taskId: UUID }).success).toBe(
      true,
    );
    expect(focusStartSchema.safeParse({ elapsedSeconds: 60 }).success).toBe(false);
    expect(focusStartSchema.safeParse({ startedAt: '2030-01-01T00:00:00Z' }).success).toBe(false);
    expect(focusStartSchema.parse({ note: '  ' }).note).toBeNull();
    expect(focusCompleteSchema.safeParse({ note: 'x'.repeat(501) }).success).toBe(false);
    expect(focusCompleteSchema.safeParse({ actualSeconds: 10 }).success).toBe(false);
    expect(focusExtendSchema.safeParse({ minutes: 0 }).success).toBe(false);
    expect(focusExtendSchema.safeParse({ minutes: 60 }).success).toBe(true);
  });

  it('validates history queries', () => {
    expect(focusHistoryQuerySchema.parse({})).toEqual({ kind: 'focus', limit: 20 });
    expect(focusHistoryQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(focusHistoryQuerySchema.safeParse({ from: '2030-02-30' }).success).toBe(false);
    expect(focusHistoryQuerySchema.safeParse({ kind: 'nap' }).success).toBe(false);
  });

  it('maps domain errors onto codes the web localises', () => {
    const notFound = toFocusApiError(new FocusNotFoundError('task')) as ApiException;
    expect(notFound.getStatus()).toBe(HttpStatus.NOT_FOUND);
    const busy = toFocusApiError(
      new FocusWriteError('CONFLICT', 'busy', { reason: 'session_active' }),
    ) as ApiException;
    expect(busy.getStatus()).toBe(HttpStatus.CONFLICT);
    for (const code of [
      'NOT_FOUND',
      'VERSION_CONFLICT',
      'CONFLICT',
      'TASK_ARCHIVED',
      'GOAL_ARCHIVED',
    ]) {
      expect(API_ERROR_CODES).toContain(code);
    }
    const other = new Error('x');
    expect(toFocusApiError(other)).toBe(other);
  });

  it('analytics (P5-02, ADR-0050): the response mirrors the type; ranges and caps agree', () => {
    expectTypeOf<z.output<typeof focusAnalyticsSchema>>().toEqualTypeOf<FocusAnalyticsReport>();
    expect([...FOCUS_ANALYTICS_RANGE_VALUES]).toEqual([...FOCUS_ANALYTICS_RANGES]);
    expect(FOCUS_ANALYTICS_MAX_DAYS).toBe(FOCUS_ANALYTICS_LIMITS.maxRangeDays);
  });

  it('validates analytics queries', () => {
    expect(focusAnalyticsQuerySchema.parse({})).toEqual({ range: '7d' });
    expect(focusAnalyticsQuerySchema.parse({ range: '90d' })).toEqual({ range: '90d' });
    expect(focusAnalyticsQuerySchema.safeParse({ range: '1y' }).success).toBe(false);
    expect(focusAnalyticsQuerySchema.safeParse({ range: '7d', from: '2030-01-01' }).success).toBe(
      false,
    );
    expect(focusAnalyticsQuerySchema.safeParse({ range: 'custom' }).success).toBe(false);
    const custom = { range: 'custom', from: '2030-01-01', to: '2030-12-31' };
    expect(focusAnalyticsQuerySchema.safeParse(custom).success).toBe(true);
    expect(focusAnalyticsQuerySchema.safeParse({ ...custom, to: '2031-01-01' }).success).toBe(true);
    expect(focusAnalyticsQuerySchema.safeParse({ ...custom, to: '2031-01-02' }).success).toBe(
      false,
    );
    expect(focusAnalyticsQuerySchema.safeParse({ ...custom, to: '2029-12-31' }).success).toBe(
      false,
    );
    expect(focusAnalyticsQuerySchema.safeParse({ ...custom, extra: 1 }).success).toBe(false);
  });
});
