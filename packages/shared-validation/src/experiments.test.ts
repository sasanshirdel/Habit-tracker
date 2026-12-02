import { describe, expect, it } from 'vitest';
import {
  experimentCreateSchema,
  experimentListQuerySchema,
  experimentPlanSchema,
  experimentUpdateSchema,
} from './experiments.js';

// Backlog P6-05 (ADR-0059): the shape rules of experiments.

const HABIT = '0195f6b4-6e2c-7a3e-9c4d-2f1a3b4c5d6e';
const base = {
  hypothesis: '  Checking in right after breakfast helps  ',
  change: 'Move the habit to the morning',
  metricId: 'habits.completion_rate',
  subject: { kind: 'habit', id: HABIT },
  startDate: '2026-03-14',
  durationDays: 14,
  successRule: { kind: 'at_least', value: 0.8 },
} as const;

describe('experimentCreateSchema', () => {
  it('accepts a habit experiment and trims the texts', () => {
    const out = experimentCreateSchema.parse(base);
    expect(out.hypothesis).toBe('Checking in right after breakfast helps');
    expect(out.recommendationId).toBeUndefined();
  });

  it('refuses a duration other than 7, 14, 21 or 28 days', () => {
    expect(experimentCreateSchema.safeParse({ ...base, durationDays: 10 }).success).toBe(false);
  });

  it('pairs each metric with its subject', () => {
    const bad = [
      { metricId: 'tasks.on_time_rate', subject: { kind: 'habit', id: HABIT } },
      { metricId: 'focus.time', subject: { kind: 'tasks' } },
      { metricId: 'habits.weekday_completion', subject: { kind: 'habit', id: HABIT } },
      { metricId: 'habits.completion_rate', subject: { kind: 'habit', id: HABIT, weekday: 3 } },
      { metricId: 'habits.completion_rate', subject: { kind: 'habit' } },
      { metricId: 'habits.completion_rate', subject: { kind: 'habits', id: HABIT } },
    ];
    for (const b of bad)
      expect(experimentCreateSchema.safeParse({ ...base, ...b }).success).toBe(false);
    expect(
      experimentCreateSchema.safeParse({
        ...base,
        metricId: 'habits.weekday_completion',
        subject: { kind: 'habit', id: HABIT, weekday: 6 },
      }).success,
    ).toBe(true);
  });

  it('keeps the rule in the metric’s unit', () => {
    const rule = (metricId: string, kind: string, value: number, subject: object) =>
      experimentPlanSchema.safeParse({ metricId, subject, successRule: { kind, value } }).success;
    expect(rule('habits.completion_rate', 'at_least', 1, { kind: 'habits' })).toBe(true);
    expect(rule('habits.completion_rate', 'at_least', 1.2, { kind: 'habits' })).toBe(false);
    expect(rule('habits.completion_rate', 'improve_by', 0, { kind: 'habits' })).toBe(false);
    expect(rule('focus.time', 'at_least', 1800, { kind: 'focus' })).toBe(true);
    expect(rule('focus.time', 'at_least', 1800.5, { kind: 'focus' })).toBe(false);
    expect(rule('focus.time', 'improve_by', 90_000, { kind: 'focus' })).toBe(false);
  });

  it('limits the texts', () => {
    expect(experimentCreateSchema.safeParse({ ...base, hypothesis: 'x'.repeat(501) }).success).toBe(
      false,
    );
    expect(experimentCreateSchema.safeParse({ ...base, change: '   ' }).success).toBe(false);
  });
});

describe('experimentUpdateSchema and the list query', () => {
  it('needs expectedVersion; a blank conclusion clears it', () => {
    expect(experimentUpdateSchema.safeParse({ conclusion: 'x' }).success).toBe(false);
    expect(
      experimentUpdateSchema.parse({ expectedVersion: 2, conclusion: '  ' }).conclusion,
    ).toBeNull();
    expect(
      experimentUpdateSchema.safeParse({ expectedVersion: 1, conclusion: 'x'.repeat(1001) })
        .success,
    ).toBe(false);
  });

  it('defaults to every state', () => {
    expect(experimentListQuerySchema.parse({}).status).toEqual([
      'planned',
      'running',
      'completed',
      'cancelled',
    ]);
    expect(experimentListQuerySchema.safeParse({ status: 'running,nope' }).success).toBe(false);
  });
});
