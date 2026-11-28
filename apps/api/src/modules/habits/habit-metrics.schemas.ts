import { z } from 'zod';
import { HABIT_LIMITS, habitMetricsQuerySchema } from '@habit/shared-validation';
import { component } from '../../openapi/index.js';

/**
 * Schemas of the metrics route (backlog P3-05, ADR-0034). The query rule comes from
 * `@habit/shared-validation`; the response schemas mirror `@habit/shared-types` (asserted in
 * `habit-metrics.test.ts`). Definitions: `docs/metrics.md`.
 */

export const metricsQuerySchema = habitMetricsQuerySchema.meta({
  description:
    `Inclusive window (YYYY-MM-DD), at most ${HABIT_LIMITS.statusRangeMaxDays} days; give both ` +
    `\`from\` and \`to\`, or neither for the last ${HABIT_LIMITS.metricsDefaultWindowDays} days ` +
    'up to your today.',
});

const localDate = (description: string) => z.iso.date().meta({ description });

export const habitStreakRunSchema = component(
  z.strictObject({
    start: localDate('First day of the first completed day or period.'),
    end: localDate('Last day of the last completed day or period.'),
    length: z.int().min(1).meta({ description: 'Completed days (or periods), not calendar days.' }),
    current: z.boolean().meta({ description: 'No missed day/period follows it up to today.' }),
    truncated: z
      .boolean()
      .meta({ description: 'Reaches the start of the capped history: may have begun earlier.' }),
  }),
  {
    id: 'HabitStreakRun',
    description:
      'A streak: consecutive completed days (or periods) with no missed one between them; skipped, paused, unscheduled and still-open days neither break nor extend it.',
  },
);

export const habitStreakSchema = component(
  z.strictObject({
    length: z.int().min(0),
    start: localDate('First day of the streak.').nullable(),
    end: localDate('Last day of the streak.').nullable(),
    truncated: z.boolean(),
  }),
  {
    id: 'HabitStreak',
    description: 'The current or longest streak; `length` 0 with `start`/`end` `null` when none.',
  },
);

const completionShape = {
  completed: z.int().min(0).meta({
    description: 'Completed occurrences (frequency habits: completions counted up to each target).',
  }),
  missed: z.int().min(0).meta({
    description: 'Required occurrences not completed in closed days/periods.',
  }),
  skipped: z.int().min(0).meta({ description: 'Skipped (excused) days.' }),
  open: z.int().min(0).meta({ description: 'Days or periods still open: not judged yet.' }),
  rate: z.number().min(0).max(1).nullable().meta({
    description: '`completed ÷ (completed + missed)`; `null` when nothing was judged.',
  }),
};

export const habitCompletionSummarySchema = component(z.strictObject(completionShape), {
  id: 'HabitCompletionSummary',
  description: 'Judged occurrences of a window and the completion rate.',
});

export const habitConsistencyBucketSchema = component(
  z.strictObject({
    start: localDate('First day of the calendar week or month.'),
    end: localDate('Last day of the calendar week or month.'),
    partial: z.boolean().meta({ description: 'The window covers only part of it.' }),
    ...completionShape,
  }),
  {
    id: 'HabitConsistencyBucket',
    description:
      'One calendar week (your week start) or month (your calendar: Gregorian or Solar Hijri) of the window.',
  },
);

export const habitMetricsResponseSchema = component(
  z.strictObject({
    habitId: z.uuid(),
    today: localDate('Your local date the metrics were computed for.'),
    unit: z.enum(['day', 'period']).meta({
      description: 'Streaks count scheduled days, or weeks/months of a frequency habit.',
    }),
    from: localDate('First day of the window.'),
    to: localDate('Last day of the window.'),
    history: z.strictObject({
      from: localDate('First day streaks looked at.').nullable(),
      to: localDate('Last day streaks looked at (your today).').nullable(),
      complete: z.boolean().meta({ description: 'The history reaches the habit’s start.' }),
    }),
    currentStreak: habitStreakSchema,
    longestStreak: habitStreakSchema,
    streaks: z.array(habitStreakRunSchema).meta({
      description: 'Streaks overlapping the window, oldest first.',
    }),
    completion: habitCompletionSummarySchema,
    weekly: z.array(habitConsistencyBucketSchema),
    monthly: z.array(habitConsistencyBucketSchema),
  }),
  {
    id: 'HabitMetrics',
    description:
      'Streaks, completion rate and weekly/monthly consistency of one habit, computed from its statuses (never stored; definitions in docs/metrics.md, ADR-0034).',
  },
);
