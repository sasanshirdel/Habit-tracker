import { describe, expect, expectTypeOf, it } from 'vitest';
import { METRIC_REGISTRY } from '@habit/habit-engine';
import {
  ANALYTICS_GRANULARITIES,
  ANALYTICS_METRIC_IDS,
  type AnalyticsDefinitionsResponse,
  type AnalyticsMetricsResponse,
} from '@habit/shared-types';
import {
  ANALYTICS_GRANULARITY_VALUES,
  ANALYTICS_METRIC_ID_VALUES,
  analyticsMetricsQuerySchema,
} from '@habit/shared-validation';
import type { z } from 'zod';
import { ANALYTICS_SCHEDULES } from './analytics-jobs.js';
import { analyticsDefinitionsSchema, analyticsMetricsSchema } from './analytics.schemas.js';
import { AnalyticsService, metricIdsFor } from './analytics.service.js';

describe('analytics contract (P6-01, ADR-0055)', () => {
  it('shared-validation repeats the shared-types lists exactly', () => {
    expect([...ANALYTICS_METRIC_ID_VALUES]).toEqual([...ANALYTICS_METRIC_IDS]);
    expect([...ANALYTICS_GRANULARITY_VALUES]).toEqual([...ANALYTICS_GRANULARITIES]);
  });

  it('response schemas mirror the shared types', () => {
    expectTypeOf<
      z.output<typeof analyticsDefinitionsSchema>
    >().toExtend<AnalyticsDefinitionsResponse>();
    expectTypeOf<z.output<typeof analyticsMetricsSchema>>().toExtend<AnalyticsMetricsResponse>();
    const service = new AnalyticsService(undefined as never);
    const definitions = service.definitions();
    expect(analyticsDefinitionsSchema.parse(definitions)).toEqual(definitions);
    expect(definitions.metrics.map((m) => m.id)).toEqual(METRIC_REGISTRY.map((m) => m.id));
  });

  it('parses ids, defaults the period and refuses bad ranges', () => {
    expect(analyticsMetricsQuerySchema.parse({})).toEqual({ period: 'week' });
    expect(
      analyticsMetricsQuerySchema.parse({ ids: 'habits.active, focus.time,habits.active' }).ids,
    ).toEqual(['habits.active', 'focus.time']);
    for (const bad of [
      { ids: 'habits.nope' },
      { ids: '' },
      { period: 'year' },
      { from: '2026-01-01' },
      { from: '2026-01-02', to: '2026-01-01' },
      { from: '2025-01-01', to: '2026-01-02' },
      { other: '1' },
    ]) {
      expect(analyticsMetricsQuerySchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('day granularity leaves out the period-only metrics', () => {
    expect(metricIdsFor('day')).not.toContain('habits.heatmap');
    expect(metricIdsFor('day')).not.toContain('habits.current_streak');
    expect(metricIdsFor('week')).toEqual([...ANALYTICS_METRIC_IDS]);
  });

  it('declares the nightly materialisation and the 15-minute sweep in UTC cron', () => {
    expect(ANALYTICS_SCHEDULES.map((s) => [s.id, s.job.name, s.cron])).toEqual([
      ['analytics.materialise-daily', 'analytics.materialise', '10 0 * * *'],
      ['analytics.recompute-stale-15m', 'analytics.recompute-stale', '*/15 * * * *'],
    ]);
  });
});
