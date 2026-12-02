import { z } from 'zod';
import { habitDateSchema } from './habits.js';

/**
 * Input rules of the analytics read API (backlog P6-01, ADR-0055). The value lists repeat
 * `@habit/shared-types` (`ANALYTICS_METRIC_IDS`, `ANALYTICS_GRANULARITIES`; a test in the API
 * keeps them equal).
 */
export const ANALYTICS_METRIC_ID_VALUES = [
  'habits.active',
  'habits.completed',
  'habits.missed',
  'habits.skipped',
  'habits.completion_rate',
  'habits.consistency',
  'habits.current_streak',
  'habits.longest_streak',
  'habits.weekday_completion',
  'habits.heatmap',
  'goals.active',
  'goals.completed',
  'goals.progress_average',
  'goals.on_track',
  'goals.off_track',
  'tasks.completed',
  'tasks.overdue',
  'tasks.on_time_rate',
  'focus.time',
  'focus.sessions',
] as const;
export const ANALYTICS_GRANULARITY_VALUES = ['day', 'week', 'month'] as const;

/** Longest `from`..`to` span, in days (inclusive). */
export const ANALYTICS_MAX_DAYS = 366;

/** Default span when `from`/`to` are left out, ending today: 30 days, 12 weeks, 12 months. */
export const ANALYTICS_DEFAULT_DAYS = { day: 30, week: 84, month: 365 } as const;

const metricIdSchema = z.enum(ANALYTICS_METRIC_ID_VALUES);

/** `GET /analytics/metrics`: `ids` comma-separated (default: every metric of the granularity). */
export const analyticsMetricsQuerySchema = z
  .strictObject({
    ids: z
      .string()
      .max(1000)
      .transform((raw, ctx) => {
        const ids = raw.split(',').map((s) => s.trim());
        const out: z.output<typeof metricIdSchema>[] = [];
        for (const id of ids) {
          const parsed = metricIdSchema.safeParse(id);
          if (!parsed.success) {
            ctx.addIssue({ code: 'custom', message: `unknown metric id "${id.slice(0, 64)}"` });
            return z.NEVER;
          }
          if (!out.includes(parsed.data)) out.push(parsed.data);
        }
        return out;
      })
      .optional(),
    period: z.enum(ANALYTICS_GRANULARITY_VALUES).default('week'),
    from: habitDateSchema.optional(),
    to: habitDateSchema.optional(),
  })
  .superRefine((q, ctx) => {
    if ((q.from === undefined) !== (q.to === undefined)) {
      ctx.addIssue({ code: 'custom', path: ['from'], message: 'give from and to together' });
      return;
    }
    if (q.from !== undefined && q.to !== undefined) {
      const days = (Date.parse(q.to) - Date.parse(q.from)) / 86_400_000 + 1;
      if (days < 1 || days > ANALYTICS_MAX_DAYS) {
        ctx.addIssue({
          code: 'custom',
          path: ['from'],
          message: `from must be on or before to, at most ${ANALYTICS_MAX_DAYS} days`,
        });
      }
    }
  });
export type AnalyticsMetricsQuery = z.output<typeof analyticsMetricsQuerySchema>;
