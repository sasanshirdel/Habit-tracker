import { z } from 'zod';
import {
  EXPERIMENT_DURATIONS,
  EXPERIMENT_LIMITS,
  EXPERIMENT_METRIC_IDS,
  EXPERIMENT_PHASES,
  EXPERIMENT_RULE_KINDS,
  EXPERIMENT_STATUSES,
  EXPERIMENT_SUBJECT_KINDS,
  RECOMMENDATION_OUTCOMES,
} from '@habit/shared-types';
import {
  experimentCreateSchema,
  experimentListQuerySchema,
  experimentUpdateSchema,
  experimentVersionSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith, pageInfoSchema } from '../../openapi/index.js';

/**
 * Schemas of the experiment routes (backlog P6-05, ADR-0059). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `experiments.test.ts`).
 */

const instant = (description: string) => z.iso.datetime().meta({ description });
const stamp = (description: string) => z.iso.datetime().nullable().meta({ description });
const localDate = z.iso.date();

export const experimentIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your experiments.' });
export const experimentListParamsSchema = experimentListQuerySchema;

export const experimentCreateBodySchema = experimentCreateSchema.meta({
  description:
    '`recommendationId` (optional): an accepted recommendation of yours, which moves to ' +
    '`experimenting`. `metricId` with its `subject`: `habits.completion_rate` — `{kind: habit, ' +
    'id}` or `{kind: habits}`; `habits.weekday_completion` — `{kind: habit, id, weekday 1..7}`; ' +
    '`tasks.on_time_rate` — `{kind: tasks}`; `focus.time` — `{kind: focus}`. `startDate` at most ' +
    `${EXPERIMENT_LIMITS.startPastDays} days before your today and ${EXPERIMENT_LIMITS.startFutureDays} after it; ` +
    '`durationDays` 7, 14, 21 or 28. `successRule` `{kind: at_least | improve_by, value}` in the ' +
    "metric's unit (a share 0..1; seconds per day for focus). A window that has already closed is " +
    'evaluated at once.',
});

export const experimentUpdateBodySchema = experimentUpdateSchema.meta({
  description:
    '`expectedVersion` (required). `hypothesis`, `change` and `conclusion` (null or blank clears ' +
    `it; at most ${EXPERIMENT_LIMITS.conclusionMaxLength} characters) any time but after a cancel; ` +
    '`startDate`, `durationDays` and `successRule` only while the experiment is planned.',
});

export const experimentVersionBodySchema = experimentVersionSchema.meta({
  description: '`expectedVersion` (required): 409 `VERSION_CONFLICT` when it changed.',
});

const statusCounts = z.strictObject(
  Object.fromEntries(EXPERIMENT_STATUSES.map((s) => [s, z.int().min(0)])) as Record<
    (typeof EXPERIMENT_STATUSES)[number],
    z.ZodInt
  >,
);

const rangeSchema = z.strictObject({ from: localDate, to: localDate });

const sideSchema = z.strictObject({
  range: rangeSchema,
  value: z
    .number()
    .nullable()
    .meta({ description: 'The metric over the window; null without data.' }),
  sampleSize: z.int().min(0),
  counts: z.record(z.string(), z.number()),
});

const evaluationSchema = z.strictObject({
  baseline: sideSchema,
  result: sideSchema,
  target: z.number().nullable(),
  delta: z.number().nullable(),
  minSamples: z.int().min(0),
  outcome: z.enum(RECOMMENDATION_OUTCOMES),
  unclearReason: z.enum(['baseline_insufficient', 'result_insufficient']).nullable(),
  rulesVersion: z.int().min(1),
});

export const experimentSchema = component(
  z.strictObject({
    id: z.uuid(),
    recommendationId: z.uuid().nullable(),
    status: z.enum(EXPERIMENT_STATUSES),
    phase: z.enum(EXPERIMENT_PHASES).meta({
      description:
        'What to show on your today: `running` once the start has come, `awaiting_evaluation` once the window has closed (until the nightly job or `POST …/evaluate`).',
    }),
    hypothesis: z.string(),
    change: z.string(),
    metricId: z.enum(EXPERIMENT_METRIC_IDS),
    subject: z.strictObject({
      kind: z.enum(EXPERIMENT_SUBJECT_KINDS),
      id: z.uuid().nullable(),
      weekday: z.int().min(1).max(7).nullable(),
      name: z.string().nullable().meta({ description: 'The habit’s current name.' }),
    }),
    successRule: z.strictObject({ kind: z.enum(EXPERIMENT_RULE_KINDS), value: z.number() }),
    baseline: rangeSchema,
    window: rangeSchema,
    durationDays: z.union(EXPERIMENT_DURATIONS.map((d) => z.literal(d))),
    progress: z
      .strictObject({ day: z.int().min(1), of: z.int().min(1), soFar: sideSchema })
      .nullable()
      .meta({ description: 'While running: day X of N and the value so far (provisional).' }),
    evaluation: evaluationSchema.nullable(),
    outcome: z.enum(RECOMMENDATION_OUTCOMES).nullable(),
    conclusion: z.string().nullable(),
    startedAt: stamp('Started (UTC).'),
    evaluatedAt: stamp('Evaluated (UTC).'),
    cancelledAt: stamp('Cancelled (UTC).'),
    version: z.int().min(1).meta({ description: 'Send as `expectedVersion` with a write.' }),
    createdAt: instant('Created (UTC).'),
    updatedAt: instant('Last changed (UTC).'),
  }),
  { id: 'Experiment', description: 'One of your improvement experiments (ADR-0059).' },
);

export const experimentListSchema = component(
  z.strictObject({
    data: z.array(experimentSchema),
    page: pageInfoSchema,
    counts: statusCounts.meta({ description: 'How many of yours are in each state.' }),
    today: localDate,
    calendar: z.enum(['gregorian', 'solar_hijri']),
  }),
  { id: 'ExperimentList', description: 'Your experiments in the states asked for, newest first.' },
);

export const experimentNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'ExperimentNotFoundError',
    description:
      '404 `NOT_FOUND`: the experiment (or the recommendation named) is not one of yours — missing and someone else’s look the same.',
  },
);

export const EXPERIMENT_CONFLICT_REASONS = [
  'invalid_transition',
  'not_planned',
  'window_open',
  'recommendation_not_accepted',
  'subject_not_found',
  'start_out_of_range',
  'active_limit',
  'row_limit',
] as const;
export type ExperimentConflictReason = (typeof EXPERIMENT_CONFLICT_REASONS)[number];

export const experimentConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['VERSION_CONFLICT', 'CONFLICT']),
    z
      .strictObject({
        currentVersion: z.int().min(1).optional(),
        reason: z.enum(EXPERIMENT_CONFLICT_REASONS).optional(),
        status: z.enum(EXPERIMENT_STATUSES).optional(),
      })
      .optional(),
  ),
  {
    id: 'ExperimentConflictError',
    description:
      '409: `VERSION_CONFLICT` (`details.currentVersion`), or `CONFLICT` with `details.reason`: `invalid_transition` (not from `details.status`), `not_planned` (dates or rule after the start), `window_open` (evaluate before the window closed), `recommendation_not_accepted`, `subject_not_found` (no such habit of yours), `start_out_of_range`, `active_limit`, `row_limit`.',
  },
);
