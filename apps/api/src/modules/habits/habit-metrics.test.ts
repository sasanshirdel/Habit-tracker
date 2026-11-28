import type {
  CompletionSummary,
  ConsistencyBucket,
  MetricsResult,
  MetricsUnit,
  StreakRun,
  StreakSummary,
} from '@habit/habit-engine';
import type {
  HabitCompletionSummary,
  HabitConsistencyBucket,
  HabitMetrics,
  HabitMetricsUnit,
  HabitStreak,
  HabitStreakRun,
} from '@habit/shared-types';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import {
  habitCompletionSummarySchema,
  habitConsistencyBucketSchema,
  habitMetricsResponseSchema,
  habitStreakRunSchema,
  habitStreakSchema,
  metricsQuerySchema,
} from './habit-metrics.schemas.js';

// Contracts of the metrics route (P3-05, ADR-0034): the engine's result, the shared contract and
// the OpenAPI response schema describe the same shape.
describe('metrics contracts (P3-05, ADR-0034)', () => {
  it('the engine result is the shared contract', () => {
    expectTypeOf<MetricsResult>().toEqualTypeOf<Omit<HabitMetrics, 'habitId'>>();
    expectTypeOf<StreakRun>().toEqualTypeOf<HabitStreakRun>();
    expectTypeOf<StreakSummary>().toEqualTypeOf<HabitStreak>();
    expectTypeOf<CompletionSummary>().toEqualTypeOf<HabitCompletionSummary>();
    expectTypeOf<ConsistencyBucket>().toEqualTypeOf<HabitConsistencyBucket>();
    expectTypeOf<MetricsUnit>().toEqualTypeOf<HabitMetricsUnit>();
  });

  it('response schemas mirror @habit/shared-types', () => {
    expectTypeOf<z.output<typeof habitMetricsResponseSchema>>().toEqualTypeOf<HabitMetrics>();
    expectTypeOf<z.output<typeof habitStreakRunSchema>>().toEqualTypeOf<HabitStreakRun>();
    expectTypeOf<z.output<typeof habitStreakSchema>>().toEqualTypeOf<HabitStreak>();
    expectTypeOf<
      z.output<typeof habitCompletionSummarySchema>
    >().toEqualTypeOf<HabitCompletionSummary>();
    expectTypeOf<
      z.output<typeof habitConsistencyBucketSchema>
    >().toEqualTypeOf<HabitConsistencyBucket>();
  });

  it('the query takes both dates or neither', () => {
    expect(metricsQuerySchema.safeParse({}).success).toBe(true);
    expect(metricsQuerySchema.safeParse({ from: '2026-01-01', to: '2026-03-31' }).success).toBe(
      true,
    );
    expect(metricsQuerySchema.safeParse({ from: '2026-01-01' }).success).toBe(false);
  });
});
