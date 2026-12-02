import { z } from 'zod';
import {
  ANALYTICS_METRIC_IDS,
  INSIGHT_ACTION_TARGETS,
  INSIGHT_CONFIDENCES,
  INSIGHT_SUBJECT_KINDS,
  INSIGHT_TYPES,
} from '@habit/shared-types';
import { component } from '../../openapi/index.js';

/**
 * Response schema of `GET /insights` (backlog P6-03, ADR-0057); mirrors `InsightsResponse` in
 * `@habit/shared-types` (asserted in `insights.test.ts`).
 */
const localDate = (description: string) => z.iso.date().meta({ description });
const range = z.strictObject({
  from: localDate('First local date (inclusive).'),
  to: localDate('Last local date (inclusive).'),
});
const numbers = z
  .record(z.string(), z.number())
  .meta({ description: 'Named numbers: counts, ratios 0..1, an ISO weekday 1..7, days, weeks.' });
const side = z.strictObject({
  range,
  sampleSize: z
    .int()
    .min(0)
    .meta({ description: 'Judged occurrences, weekday dates or tasks the rule saw.' }),
  periodsWithData: z.int().min(0).meta({ description: 'Weeks of the range with data.' }),
  values: numbers,
});
const message = z.strictObject({
  key: z.string().meta({ description: 'Message key (web i18n, `insights.types.<type>.*`).' }),
  params: numbers,
});

export const insightsSchema = component(
  z.strictObject({
    today: localDate('Today in your profile time zone.'),
    timeZone: z.string(),
    weekStart: z.enum(['saturday', 'sunday', 'monday']),
    calendar: z.enum(['gregorian', 'solar_hijri']),
    rulesVersion: z.int().min(1),
    insights: z.array(
      z.strictObject({
        id: z.string().meta({
          description:
            'Stable fingerprint `v<rules>:<type>:<subject kind>:<subject id or ->:<from>..<to>`.',
        }),
        key: z.string().meta({ description: '`<type>:<subject kind>:<subject id or ->`.' }),
        type: z.enum(INSIGHT_TYPES),
        subject: z.strictObject({
          kind: z.enum(INSIGHT_SUBJECT_KINDS),
          id: z.uuid().nullable(),
          name: z.string().nullable(),
        }),
        metricId: z.enum(ANALYTICS_METRIC_IDS),
        confidence: z.enum(INSIGHT_CONFIDENCES),
        range,
        evidence: side.extend({ comparison: side.nullable() }),
        description: message,
        action: message.extend({ target: z.enum(INSIGHT_ACTION_TARGETS) }),
        successMeasure: message,
      }),
    ),
  }),
  { id: 'Insights', description: 'Your current insights (ADR-0057).' },
);
