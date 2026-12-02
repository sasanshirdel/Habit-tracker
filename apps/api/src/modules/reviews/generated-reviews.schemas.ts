import { z } from 'zod';
import {
  GENERATED_REVIEW_ACTION_TYPES,
  GENERATED_REVIEW_GOAL_STATUSES,
  GENERATED_REVIEW_KINDS,
  GENERATED_REVIEW_LIMITS,
  GENERATED_REVIEW_STATUSES,
} from '@habit/shared-types';
import { generatedReviewListQuerySchema } from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';

/**
 * Schemas of the generated review routes (backlog P6-06, ADR-0060). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `generated-reviews.test.ts`).
 */

const localDate = (description: string) => z.iso.date().meta({ description });
const count = z.int().min(0);
const ratio = z.number().min(0).max(1);
const weekday = z.int().min(1).max(7);
const range = z.strictObject({
  start: localDate('First date.'),
  end: localDate('Last date.'),
});

export const generatedReviewIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your generated reviews.' });
export const generatedReviewListParamsSchema = generatedReviewListQuerySchema;

const habitLine = z.strictObject({
  habitId: z.uuid(),
  completed: count,
  missed: count,
  rate: ratio,
});
const goalLine = z.strictObject({
  goalId: z.uuid(),
  progress: ratio.nullable(),
  status: z.enum(GENERATED_REVIEW_GOAL_STATUSES),
  targetDate: z.iso.date().nullable(),
});

export const generatedReviewPayloadSchema = component(
  z.strictObject({
    rulesVersion: z.int().min(1),
    kind: z.enum(GENERATED_REVIEW_KINDS),
    period: range,
    previous: range,
    asOf: localDate('The day after the period: the reference date of every value.'),
    empty: z.boolean(),
    achievements: z.strictObject({
      habits: z.array(habitLine),
      goalsCompleted: z.array(z.strictObject({ goalId: z.uuid(), completedOn: z.iso.date() })),
      milestones: z.array(z.strictObject({ goalId: z.uuid(), count: z.int().min(1) })),
      tasksCompleted: count,
      taskIds: z.array(z.uuid()),
      focusSeconds: count,
      focusSessions: count,
      streaks: z.array(
        z.strictObject({
          habitId: z.uuid(),
          unit: z.enum(['day', 'period']),
          length: z.int().min(1),
        }),
      ),
    }),
    consistency: z.strictObject({
      completed: count,
      missed: count,
      skipped: count,
      completionRate: ratio.nullable(),
      consistency: ratio.nullable(),
      previousCompletionRate: ratio.nullable(),
      previousConsistency: ratio.nullable(),
      change: z.number().min(-1).max(1).nullable(),
      weekdays: z.array(
        z.strictObject({ weekday, completed: count, missed: count, rate: ratio.nullable() }),
      ),
    }),
    challenges: z.strictObject({
      habits: z.array(habitLine),
      overdueTasks: count,
      overdueTaskIds: z.array(z.uuid()),
      offTrackGoals: z.array(goalLine),
      weakWeekday: z
        .strictObject({ weekday, rate: ratio, otherRate: ratio, gap: ratio })
        .nullable(),
    }),
    goals: z.array(goalLine),
    nextActions: z
      .array(
        z.strictObject({
          type: z.enum(GENERATED_REVIEW_ACTION_TYPES),
          source: z.enum(['insight', 'rule']),
          habitId: z.uuid().nullable(),
          goalId: z.uuid().nullable(),
          weekday: weekday.nullable(),
        }),
      )
      .max(GENERATED_REVIEW_LIMITS.nextActionsMax),
  }),
  {
    id: 'GeneratedReviewPayload',
    description:
      'The rule-based review of one closed period: ids and numbers only (ratios 0..1). Lists hold ' +
      `at most ${GENERATED_REVIEW_LIMITS.itemsMax} items; next actions at most ` +
      `${GENERATED_REVIEW_LIMITS.nextActionsMax}.`,
  },
);

const subjectName = z.strictObject({
  id: z.uuid(),
  name: z.string().nullable().meta({ description: 'Current name; `null` once deleted.' }),
});

export const generatedReviewSchema = component(
  z.strictObject({
    id: z.uuid(),
    kind: z.enum(GENERATED_REVIEW_KINDS),
    status: z.enum(GENERATED_REVIEW_STATUSES),
    periodStart: localDate('First date of the period.'),
    periodEnd: localDate('Last date of the period.'),
    timeZone: z.string().meta({ description: 'The time zone the period was computed in.' }),
    weekStart: z.enum(['saturday', 'sunday', 'monday']),
    calendar: z.enum(['gregorian', 'solar_hijri']),
    rulesVersion: z.int().min(1),
    generatedAt: z.iso.datetime().meta({ description: 'When it was generated (UTC).' }),
    payload: generatedReviewPayloadSchema,
    names: z.strictObject({
      habits: z.array(subjectName),
      goals: z.array(subjectName),
      tasks: z.array(subjectName),
    }),
  }),
  { id: 'GeneratedReview', description: 'One of your generated weekly or monthly reviews.' },
);

export const generatedReviewListSchema = component(
  z.strictObject({ items: z.array(generatedReviewSchema) }),
  { id: 'GeneratedReviewList', description: 'Your generated reviews, newest period first.' },
);

export const generatedReviewNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'GeneratedReviewNotFoundError',
    description:
      '404 `NOT_FOUND`: the generated review is not one of yours — missing or someone else’s look the same.',
  },
);
