import { z } from 'zod';
import {
  ANALYTICS_GRANULARITIES,
  ANALYTICS_METRIC_FAMILIES,
  ANALYTICS_METRIC_IDS,
  ANALYTICS_VALUE_UNITS,
} from '@habit/shared-types';
import { analyticsMetricsQuerySchema } from '@habit/shared-validation';
import { component } from '../../openapi/index.js';

/**
 * Schemas of the analytics routes (backlog P6-01, ADR-0055). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `analytics.test.ts`).
 */
const localDate = (description: string) => z.iso.date().meta({ description });

export const analyticsMetricsParamsSchema = analyticsMetricsQuerySchema;

export const analyticsValueSchema = z
  .union([z.number(), z.null(), z.record(z.string(), z.unknown())])
  .meta({
    description:
      'A number (count, ratio 0..1, seconds), `null` (nothing to measure), or an object: ' +
      '`streak` `{ day, period }`, `by_weekday` `{ "1".."7": { completed, missed, rate } }`, ' +
      '`by_date` `{ "YYYY-MM-DD": count }` (docs/metrics.md §7).',
  });

export const analyticsDefinitionsSchema = component(
  z.strictObject({
    metrics: z.array(
      z.strictObject({
        id: z.enum(ANALYTICS_METRIC_IDS),
        family: z.enum(ANALYTICS_METRIC_FAMILIES),
        version: z.int().min(1),
        unit: z.enum(ANALYTICS_VALUE_UNITS),
        granularities: z.array(z.enum(ANALYTICS_GRANULARITIES)),
        labelKey: z.string().meta({ description: 'Message key of the metric name (web i18n).' }),
        definition: z.string().meta({ description: 'The written definition (English).' }),
      }),
    ),
  }),
  { id: 'AnalyticsDefinitions', description: 'Every metric of the registry (ADR-0055).' },
);

export const analyticsMetricsSchema = component(
  z.strictObject({
    granularity: z.enum(ANALYTICS_GRANULARITIES),
    from: localDate('First date asked for.'),
    to: localDate('Last date asked for.'),
    today: localDate('Today in your profile time zone.'),
    timeZone: z.string(),
    weekStart: z.enum(['saturday', 'sunday', 'monday']),
    calendar: z.enum(['gregorian', 'solar_hijri']),
    metrics: z.array(
      z.strictObject({
        id: z.enum(ANALYTICS_METRIC_IDS),
        unit: z.enum(ANALYTICS_VALUE_UNITS),
        version: z.int().min(1),
        periods: z.array(
          z.strictObject({
            start: localDate('First date of the whole period.'),
            end: localDate('Last date of the whole period.'),
            closed: z.boolean().meta({ description: 'The period ended before today.' }),
            source: z.enum(['snapshot', 'live']),
            value: analyticsValueSchema,
            computedAt: z.iso.datetime(),
          }),
        ),
      }),
    ),
  }),
  { id: 'AnalyticsMetrics', description: 'Metric values per period (ADR-0055).' },
);
