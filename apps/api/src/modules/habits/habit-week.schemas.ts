import { z } from 'zod';
import { HABIT_WEEK_MAX_HABITS, HABIT_WEEK_RECENT_DAYS } from '@habit/shared-types';
import { habitWeekQuerySchema } from '@habit/shared-validation';
import { component } from '../../openapi/index.js';
import { habitDayStatusSchema, habitPeriodStatusSchema } from './habit-check-in.schemas.js';
import { habitCompletionSummarySchema, habitStreakSchema } from './habit-metrics.schemas.js';
import { habitScheduleVersionSchema, habitSchema } from './habits.schemas.js';

/**
 * Schemas of the weekly matrix read (backlog P3-07, ADR-0035). The query rule comes from
 * `@habit/shared-validation`; the response mirrors `HabitWeek` of `@habit/shared-types`
 * (asserted in `habit-week.test.ts`).
 */

export const habitWeekQueryParamsSchema = habitWeekQuerySchema.meta({
  description:
    '`start`: any local date (YYYY-MM-DD) of the week to show, default your today. ' +
    '`categoryId`: one of your categories, or `none` for uncategorised habits.',
});

const localDate = (description: string) => z.iso.date().meta({ description });

export const habitWeekRowSchema = component(
  z.strictObject({
    habit: habitSchema,
    currentVersionId: z.uuid().nullable().meta({
      description: 'The schedule version in effect on your today.',
    }),
    versions: z.array(habitScheduleVersionSchema).meta({
      description: 'The versions the week’s days (or today) use, oldest first.',
    }),
    days: z
      .array(habitDayStatusSchema)
      .length(7)
      .meta({ description: 'The seven days, in order.' }),
    recordVersions: z
      .array(z.int().min(1).nullable())
      .length(7)
      .meta({
        description:
          'Record `version` of each day (aligned with `days`); `null` = no record. Send it as a ' +
          'check-in’s `expectedVersion`.',
      }),
    periods: z.array(habitPeriodStatusSchema).meta({
      description: 'Frequency periods of the week’s days (indexed by `days[i].period`).',
    }),
    currentStreak: habitStreakSchema,
    longestStreak: habitStreakSchema,
    recent: habitCompletionSummarySchema.meta({
      description: `Completion of the last ${HABIT_WEEK_RECENT_DAYS} days up to your today.`,
    }),
  }),
  {
    id: 'HabitWeekRow',
    description: 'One habit’s row of the weekly matrix.',
  },
);

export const habitWeekSummarySchema = component(
  z.strictObject({
    scheduled: z.int().min(0),
    completed: z.int().min(0),
    rate: z.number().min(0).max(1).nullable(),
  }),
  {
    id: 'HabitWeekSummary',
    description:
      'Completed ÷ scheduled for the week: scheduled days of day-based habits (skipped and paused days excluded, future days included) and weekly periods of frequency habits ending in the week (with their targets).',
  },
);

export const habitWeekSchema = component(
  z.strictObject({
    today: localDate('Your local date (profile time zone).'),
    from: localDate('First day of the week (your week start).'),
    to: localDate('Last day of the week.'),
    weekStart: z.enum(['saturday', 'sunday', 'monday']),
    calendar: z.enum(['gregorian', 'solar_hijri']),
    recentFrom: localDate('First day of each row’s `recent` window.'),
    recentTo: localDate('Last day of each row’s `recent` window (your today).'),
    habits: z.array(habitWeekRowSchema),
    summary: habitWeekSummarySchema,
    truncated: z.boolean().meta({
      description: `More than ${HABIT_WEEK_MAX_HABITS} active habits matched; only the first are listed.`,
    }),
  }),
  {
    id: 'HabitWeek',
    description:
      'The weekly matrix: every active habit’s week, streaks and recent completion in one read (ADR-0035).',
  },
);
