import { z } from 'zod';
import {
  INSIGHT_SUBJECT_KINDS,
  INSIGHT_TYPES,
  RECOMMENDATION_FEEDBACK_REASONS,
  RECOMMENDATION_LIMITS,
  RECOMMENDATION_OUTCOMES,
  RECOMMENDATION_STATUSES,
} from '@habit/shared-types';
import {
  recommendationListQuerySchema,
  recommendationTransitionSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith, pageInfoSchema } from '../../openapi/index.js';
import { insightSchema } from '../analytics/index.js';

/**
 * Schemas of the recommendation routes (backlog P6-04, ADR-0058). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `recommendations.test.ts`).
 */

const instant = (description: string) => z.iso.datetime().meta({ description });
const stamp = (description: string) => z.iso.datetime().nullable().meta({ description });

export const recommendationIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your recommendations.' });
export const recommendationListParamsSchema = recommendationListQuerySchema;

export const recommendationTransitionBodySchema = recommendationTransitionSchema.meta({
  description:
    '`to`: the new state; `expectedVersion` (required): 409 `VERSION_CONFLICT` when it changed. ' +
    '`feedback` `{reason, note?}` is required with `rejected` and optional with `archived`; ' +
    `\`note\` at most ${RECOMMENDATION_LIMITS.noteMaxLength} characters. \`outcome\` is required ` +
    'with `evaluated` (and only then).',
});

const statusCounts = z.strictObject(
  Object.fromEntries(RECOMMENDATION_STATUSES.map((s) => [s, z.int().min(0)])) as Record<
    (typeof RECOMMENDATION_STATUSES)[number],
    z.ZodInt
  >,
);

export const recommendationSchema = component(
  z.strictObject({
    id: z.uuid(),
    insightId: z.string().meta({ description: 'The insight fingerprint when last detected.' }),
    insightKey: z.string().meta({ description: '`<type>:<subject kind>:<subject id or ->`.' }),
    type: z.enum(INSIGHT_TYPES),
    subjectKind: z.enum(INSIGHT_SUBJECT_KINDS),
    subjectId: z
      .uuid()
      .nullable()
      .meta({ description: 'The habit (`habit` only; it may since have been deleted).' }),
    status: z.enum(RECOMMENDATION_STATUSES),
    rulesVersion: z.int().min(1),
    insight: insightSchema.meta({
      description:
        'The insight as presented (a snapshot: stable after the rules or the data change); `subject.name` is the habit’s current name.',
    }),
    feedback: z
      .strictObject({
        reason: z.enum(RECOMMENDATION_FEEDBACK_REASONS),
        note: z.string().nullable(),
      })
      .nullable(),
    outcome: z.enum(RECOMMENDATION_OUTCOMES).nullable(),
    timestamps: z.strictObject({
      detectedAt: instant('Detected (UTC).'),
      presentedAt: stamp('Presented (UTC).'),
      acceptedAt: stamp('Accepted (UTC).'),
      rejectedAt: stamp('Rejected (UTC).'),
      experimentStartedAt: stamp('Experiment started (UTC).'),
      evaluatedAt: stamp('Evaluated (UTC).'),
      archivedAt: stamp('Archived (UTC).'),
    }),
    version: z.int().min(1).meta({ description: 'Send as `expectedVersion` with a transition.' }),
    createdAt: instant('Created (UTC).'),
    updatedAt: instant('Last changed (UTC).'),
  }),
  {
    id: 'Recommendation',
    description: 'One of your recommendations (an insight and its lifecycle, ADR-0058).',
  },
);

export const recommendationListSchema = component(
  z.strictObject({
    data: z.array(recommendationSchema),
    page: pageInfoSchema,
    counts: statusCounts.meta({ description: 'How many of yours are in each state.' }),
    calendar: z.enum(['gregorian', 'solar_hijri']),
  }),
  {
    id: 'RecommendationList',
    description: 'Your recommendations in the states asked for, newest first.',
  },
);

export const recommendationSyncSchema = component(
  z.strictObject({
    rulesVersion: z.int().min(1),
    created: z.int().min(0),
    presented: z.int().min(0),
    archived: z.int().min(0),
    suppressed: z.int().min(0),
    capped: z.boolean(),
  }),
  { id: 'RecommendationSync', description: 'What one sync changed (ADR-0058).' },
);

export const recommendationNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'RecommendationNotFoundError',
    description:
      '404 `NOT_FOUND`: the recommendation is not one of yours — missing and someone else’s look the same.',
  },
);

export const recommendationConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['VERSION_CONFLICT', 'CONFLICT']),
    z
      .strictObject({
        currentVersion: z.int().min(1).optional(),
        reason: z
          .enum([
            'invalid_transition',
            'actor_not_allowed',
            'feedback_required',
            'feedback_not_allowed',
            'outcome_required',
            'outcome_not_allowed',
          ])
          .optional(),
        status: z.enum(RECOMMENDATION_STATUSES).optional(),
        allowed: z.array(z.enum(RECOMMENDATION_STATUSES)).optional(),
      })
      .optional(),
  ),
  {
    id: 'RecommendationConflictError',
    description:
      '409: `VERSION_CONFLICT` (`details.currentVersion`), or `CONFLICT` with `details.reason` `invalid_transition` (no such move from `details.status`) / `actor_not_allowed` (a move only the sync makes) and `details.allowed`.',
  },
);
