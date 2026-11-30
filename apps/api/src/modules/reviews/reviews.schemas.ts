import { z } from 'zod';
import {
  PLANNER_CONFLICT_TYPES,
  REVIEW_KINDS,
  REVIEW_LIMITS,
  REVIEW_STATUSES,
} from '@habit/shared-types';
import {
  reviewCompleteSchema,
  reviewExpectedVersionQuerySchema,
  reviewListQuerySchema,
  reviewPreviewQuerySchema,
  reviewSaveSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';

/**
 * Schemas of the review routes (backlog P4-09, ADR-0047). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `reviews.test.ts`).
 */

const localDate = (description: string) => z.iso.date().meta({ description });
const instant = (description: string) => z.iso.datetime().meta({ description });
const count = z.int().min(0);
const minutes = z.int().min(0);

export const reviewIdParamSchema = z.uuid().meta({ description: 'Id of one of your reviews.' });
export const reviewPreviewParamsSchema = reviewPreviewQuerySchema;
export const reviewListParamsSchema = reviewListQuerySchema;
export const reviewExpectedVersionParamsSchema = reviewExpectedVersionQuerySchema;

export const reviewSaveBodySchema = reviewSaveSchema.meta({
  description:
    'Saves your review of the period containing `date` (`daily`: that date; `weekly`: its week ' +
    'from your week start): creates the draft on the first save, then edits it. Answers are up to ' +
    `${REVIEW_LIMITS.answerMaxLength} characters (blank = none), \`rating\` 1..5 or \`null\`; ` +
    'omitted fields keep their value. A completed review stays editable; its metrics stay frozen. ' +
    'A period that has not started yet answers 409 `CONFLICT` (`period_not_started`). ' +
    '`expectedVersion` (optional): the `version` you last saw (409 `VERSION_CONFLICT`).',
});

export const reviewCompleteBodySchema = reviewCompleteSchema.meta({
  description:
    'Completes the review and freezes its metrics. Completing a completed review changes nothing. ' +
    '`expectedVersion` (optional): 409 `VERSION_CONFLICT` if it changed.',
});

export const reviewMetricsSchema = component(
  z.strictObject({
    metricsVersion: z.int().min(1),
    period: z.strictObject({
      kind: z.enum(REVIEW_KINDS),
      startDate: localDate('First date.'),
      endDate: localDate('Last date.'),
    }),
    referenceDate: localDate(
      'Overdue tasks are judged against this date: the day after the period, or today if earlier.',
    ),
    planned: z.strictObject({
      totalMinutes: minutes,
      byKind: z.strictObject({ task: minutes, focus: minutes, break: minutes, event: minutes }),
      blockCount: count,
      availableMinutes: minutes,
    }),
    plannedTasks: z.strictObject({
      planned: count,
      done: count,
      notDone: count,
      completionRate: z.int().min(0).max(100).nullable().meta({
        description: 'Done ÷ planned, whole percent rounded down; `null` = nothing planned.',
      }),
      doneMinutes: minutes,
      notDoneMinutes: minutes,
    }),
    completed: z.strictObject({ total: count, planned: count, unplanned: count }),
    estimates: z.strictObject({
      count,
      estimatedMinutes: minutes,
      actualMinutes: minutes,
      differenceMinutes: z.int().meta({ description: 'Actual − estimated.' }),
    }),
    overdueOpen: count,
    conflicts: z.strictObject({
      total: count,
      byKind: z.record(z.enum(PLANNER_CONFLICT_TYPES), count),
    }),
    days: z.array(
      z.strictObject({
        date: localDate('The day.'),
        plannedMinutes: minutes,
        blockCount: count,
        completedTasks: count,
      }),
    ),
  }),
  {
    id: 'ReviewMetrics',
    description:
      'Planned versus actual for the period, computed by deterministic backend code (ADR-0047 §2): planned block minutes by kind (buffers excluded), planned tasks done by the period end, tasks completed in the period (by the local date of completion in your time zone) with and without a block, estimate versus actual, open tasks overdue, and planner conflicts.',
  },
);

export const reviewSchema = component(
  z.strictObject({
    id: z.uuid(),
    kind: z.enum(REVIEW_KINDS),
    periodStart: localDate('First local date of the period.'),
    periodEnd: localDate('Last local date of the period.'),
    status: z.enum(REVIEW_STATUSES),
    completedAt: instant('Completed (UTC); `null` = draft.').nullable(),
    answers: z.strictObject({
      wentWell: z.string().nullable(),
      wentBadly: z.string().nullable(),
      lessons: z.string().nullable(),
      nextFocus: z.string().nullable(),
    }),
    rating: z.int().min(REVIEW_LIMITS.ratingMin).max(REVIEW_LIMITS.ratingMax).nullable(),
    metrics: reviewMetricsSchema.nullable().meta({
      description:
        'Completed: frozen at completion. Draft: live on a single read; `null` in the list.',
    }),
    version: z
      .int()
      .min(1)
      .meta({ description: 'Send as `expectedVersion` to write conditionally.' }),
    createdAt: instant('Created (UTC).'),
    updatedAt: instant('Last changed (UTC).'),
  }),
  { id: 'Review', description: 'One of your daily or weekly reviews.' },
);

export const reviewPreviewSchema = component(
  z.strictObject({
    kind: z.enum(REVIEW_KINDS),
    periodStart: localDate('First date of the period.'),
    periodEnd: localDate('Last date of the period.'),
    today: localDate('Today in your profile time zone.'),
    timeZone: z.string(),
    metrics: reviewMetricsSchema,
    review: reviewSchema.nullable(),
  }),
  {
    id: 'ReviewPreview',
    description: 'The period of a date, its live metrics, and your review of it if you have one.',
  },
);

export const reviewListSchema = component(
  z.strictObject({
    items: z.array(reviewSchema),
    nextBefore: localDate('Pass as `before` for the next page; `null` = no more.').nullable(),
  }),
  { id: 'ReviewList', description: 'Your reviews, newest period first.' },
);

export const reviewNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'ReviewNotFoundError',
    description:
      '404 `NOT_FOUND`: the review is not one of yours — missing or someone else’s look the same.',
  },
);

export const reviewConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['VERSION_CONFLICT', 'CONFLICT']),
    z
      .strictObject({
        currentVersion: z.int().min(1).optional(),
        reason: z.enum(['period_not_started']).optional(),
      })
      .optional(),
  ),
  {
    id: 'ReviewConflictError',
    description:
      '409: `VERSION_CONFLICT` (the review is no longer `expectedVersion`; `details.currentVersion`), `CONFLICT` with `details.reason` `period_not_started`.',
  },
);
