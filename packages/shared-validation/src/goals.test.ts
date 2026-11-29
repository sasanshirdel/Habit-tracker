import { describe, expect, it } from 'vitest';
import {
  goalCreateSchema,
  goalExpectedVersionQuerySchema,
  goalListQuerySchema,
  goalRuleIssues,
  goalUpdateSchema,
} from './index.js';

const ID = '0196f0d2-6b6a-7c3e-9a51-2f1f1c0b9a10';

describe('goal schemas (P4-01, ADR-0039)', () => {
  it('creates with defaults: medium priority, not started, nulls, no start date', () => {
    expect(goalCreateSchema.parse({ title: '  Run   a marathon ', type: 'health' })).toEqual({
      title: 'Run a marathon',
      description: null,
      type: 'health',
      customType: null,
      successCriteria: null,
      targetValue: null,
      targetUnit: null,
      categoryId: null,
      targetDate: null,
      priority: 'medium',
      status: 'not_started',
    });
  });

  it('accepts every PRD goal type, priority and status', () => {
    for (const type of [
      'personal',
      'professional',
      'financial',
      'health',
      'learning',
      'outcome',
      'process',
    ]) {
      expect(goalCreateSchema.safeParse({ title: 'T', type }).success, type).toBe(true);
    }
    expect(
      goalCreateSchema.safeParse({ title: 'T', type: 'numeric', targetValue: 5 }).success,
    ).toBe(true);
    expect(
      goalCreateSchema.safeParse({ title: 'T', type: 'custom', customType: 'Family' }).success,
    ).toBe(true);
    for (const priority of ['low', 'medium', 'high', 'critical']) {
      expect(goalCreateSchema.safeParse({ title: 'T', type: 'personal', priority }).success).toBe(
        true,
      );
    }
    for (const status of ['not_started', 'in_progress', 'on_hold', 'completed', 'abandoned']) {
      expect(goalCreateSchema.safeParse({ title: 'T', type: 'personal', status }).success).toBe(
        true,
      );
    }
    expect(goalCreateSchema.safeParse({ title: 'T', type: 'dream' }).success).toBe(false);
    expect(
      goalCreateSchema.safeParse({ title: 'T', type: 'personal', priority: 'p1' }).success,
    ).toBe(false);
  });

  it('cross-field rules: custom label, numeric amount, unit needs amount, target ≥ start', () => {
    const issues = (input: Record<string, unknown>) => {
      const r = goalCreateSchema.safeParse({ title: 'T', ...input });
      return r.success ? [] : r.error.issues.map((i) => i.path.join('.'));
    };
    expect(issues({ type: 'custom' })).toEqual(['customType']);
    expect(issues({ type: 'health', customType: 'X' })).toEqual(['customType']);
    expect(issues({ type: 'numeric' })).toEqual(['targetValue']);
    expect(issues({ type: 'health', targetUnit: 'km' })).toEqual(['targetUnit']);
    expect(issues({ type: 'health', targetValue: 42.195, targetUnit: 'km' })).toEqual([]);
    expect(issues({ type: 'health', startDate: '2026-12-01', targetDate: '2026-11-30' })).toEqual([
      'targetDate',
    ]);
    expect(issues({ type: 'health', startDate: '2026-12-01', targetDate: '2026-12-01' })).toEqual(
      [],
    );
  });

  it('bounds text, amounts and dates; strict body; no visibility input', () => {
    const ok = { title: 'T', type: 'personal' };
    expect(goalCreateSchema.safeParse({ ...ok, title: '   ' }).success).toBe(false);
    expect(goalCreateSchema.safeParse({ ...ok, title: 'x'.repeat(201) }).success).toBe(false);
    expect(goalCreateSchema.safeParse({ ...ok, title: 'a\u202eb' }).success).toBe(false);
    expect(goalCreateSchema.safeParse({ ...ok, description: 'x'.repeat(2001) }).success).toBe(
      false,
    );
    expect(goalCreateSchema.parse({ ...ok, successCriteria: '  ' }).successCriteria).toBeNull();
    expect(goalCreateSchema.safeParse({ ...ok, targetValue: -1 }).success).toBe(false);
    expect(goalCreateSchema.safeParse({ ...ok, targetValue: 1.2345 }).success).toBe(false);
    expect(goalCreateSchema.safeParse({ ...ok, targetValue: 1e12 }).success).toBe(false);
    expect(goalCreateSchema.safeParse({ ...ok, startDate: '2026-02-30' }).success).toBe(false);
    expect(goalCreateSchema.safeParse({ ...ok, targetDate: '2100-01-01' }).success).toBe(false);
    expect(goalCreateSchema.safeParse({ ...ok, visibility: 'public' }).success).toBe(false);
    expect(goalCreateSchema.safeParse({ ...ok, userId: ID }).success).toBe(false);
  });

  it('updates: non-empty, nullable clears, expectedVersion alone is not a change', () => {
    expect(goalUpdateSchema.safeParse({}).success).toBe(false);
    expect(goalUpdateSchema.safeParse({ expectedVersion: 2 }).success).toBe(false);
    expect(goalUpdateSchema.parse({ status: 'completed', expectedVersion: 2 })).toEqual({
      status: 'completed',
      expectedVersion: 2,
    });
    expect(goalUpdateSchema.parse({ targetDate: null })).toEqual({ targetDate: null });
    expect(
      goalUpdateSchema.safeParse({ startDate: '2026-12-02', targetDate: '2026-12-01' }).success,
    ).toBe(false);
    expect(goalUpdateSchema.safeParse({ visibility: 'private' }).success).toBe(false);
  });

  it('merged-goal rules ignore fields that are not given', () => {
    expect(goalRuleIssues({ startDate: '2026-12-02' })).toEqual([]);
    expect(goalRuleIssues({ type: 'custom', customType: null })).toHaveLength(1);
  });

  it('list query defaults and filters; expectedVersion coerces', () => {
    expect(goalListQuerySchema.parse({})).toEqual({ state: 'active', sort: 'priority' });
    expect(
      goalListQuerySchema.parse({ state: 'archived', status: 'on_hold', categoryId: 'none' }),
    ).toMatchObject({ state: 'archived', status: 'on_hold', categoryId: 'none' });
    expect(goalListQuerySchema.safeParse({ sort: 'title' }).success).toBe(false);
    expect(goalListQuerySchema.safeParse({ limit: '5' }).success).toBe(false);
    expect(goalExpectedVersionQuerySchema.parse({ expectedVersion: '3' })).toEqual({
      expectedVersion: 3,
    });
  });
});
