import { z } from 'zod';
import { component } from '../../openapi/index.js';

/** Response schema of `GET /ai/status` (mirrors `AiStatusResponse` in `@habit/shared-types`). */
export const aiStatusSchema = component(
  z.strictObject({
    enabled: z.boolean().meta({ description: 'False when AI is off (`none` provider).' }),
    provider: z
      .string()
      .regex(/^[a-z][a-z0-9-]*$/)
      .meta({ description: 'Configured provider id (`none`, `fake`).' }),
  }),
  { id: 'AiStatus', description: 'Whether AI features are available. Never contains a key.' },
);

const localDate = z.iso.date().meta({ description: 'Local date (`YYYY-MM-DD`, Gregorian).' });

const aiUsageAmountSchema = component(
  z.strictObject({
    used: z.int().min(0),
    limit: z.int().min(0),
  }),
  {
    id: 'AiUsageAmount',
    description: '`used` of `limit` in one period; `used` may pass `limit` by one call’s overrun.',
  },
);

const aiUsagePeriodSchema = component(
  z.strictObject({
    start: localDate,
    end: localDate,
    resetsAt: z.iso
      .datetime()
      .meta({ description: 'Instant the counters start again (local midnight after `end`).' }),
    requests: aiUsageAmountSchema,
    tokens: aiUsageAmountSchema,
  }),
  { id: 'AiUsagePeriod', description: 'The local day, or the month of the user’s calendar.' },
);

/** Response schema of `GET /ai/usage` (mirrors `AiUsageResponse` in `@habit/shared-types`). */
export const aiUsageSchema = component(
  z.strictObject({
    enabled: z.boolean().meta({ description: 'Same as `AiStatus.enabled`.' }),
    timeZone: z.string().meta({ description: 'IANA time zone the periods are computed in.' }),
    calendar: z.enum(['gregorian', 'solar_hijri']),
    today: aiUsagePeriodSchema,
    month: aiUsagePeriodSchema,
    ratePerMinute: z.int().min(1).meta({ description: 'AI requests allowed per minute.' }),
  }),
  {
    id: 'AiUsage',
    description:
      'Your AI usage against your limits for today and this month (your time zone and calendar). No cost is shown.',
  },
);
