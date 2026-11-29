import { z } from 'zod';
import {
  GOAL_DELETED_RESTORE_DAYS,
  GOAL_LIST_MAX,
  GOAL_PRIORITIES,
  GOAL_STATUSES,
  GOAL_TYPES,
  GOAL_VISIBILITIES,
} from '@habit/shared-types';
import {
  goalCreateSchema,
  goalExpectedVersionQuerySchema,
  goalListQuerySchema,
  goalUpdateSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';

/**
 * Schemas of the goals routes (backlog P4-01, ADR-0039). Request rules come from
 * `@habit/shared-validation` (the web forms reuse them); response schemas mirror
 * `@habit/shared-types` (asserted in `goals.test.ts`).
 */

export const goalIdParamSchema = z.uuid().meta({ description: 'Id of one of your goals.' });

export const goalCreateBodySchema = goalCreateSchema.meta({
  description:
    'A new goal. `startDate` defaults to your today (profile time zone); `targetDate` must not ' +
    'be before it. `custom` goals need `customType` (and only they have one); `numeric` goals ' +
    'need `targetValue`; `targetUnit` needs `targetValue`. `categoryId` is one of your ' +
    'categories (the same list as habits). Defaults: priority `medium`, status `not_started`. New ' +
    'goals are always `private`.',
});

export const goalUpdateBodySchema = goalUpdateSchema.meta({
  description:
    'Any non-empty subset of the fields; `null` clears an optional one. The rules of a new goal ' +
    'are checked on the goal after the edit. Changing `type` away from `custom` drops ' +
    '`customType`; clearing `targetValue` drops `targetUnit`. A status of `completed` sets ' +
    '`completedAt`; leaving it clears it. `expectedVersion` (optional): the goal `version` you ' +
    'last saw (409 `VERSION_CONFLICT` if it changed — unless the edit changes nothing).',
});

export const goalListQueryParamsSchema = goalListQuerySchema;
export const goalExpectedVersionParamsSchema = goalExpectedVersionQuerySchema;

const localDate = (description: string) => z.iso.date().meta({ description });
const instant = (description: string) => z.iso.datetime().meta({ description });

export const goalSchema = component(
  z.strictObject({
    id: z.uuid(),
    categoryId: z.uuid().nullable().meta({ description: 'One of your categories; `null` = none.' }),
    type: z.enum(GOAL_TYPES),
    customType: z.string().nullable().meta({ description: 'Your label for a `custom` goal.' }),
    title: z.string(),
    description: z.string().nullable(),
    successCriteria: z
      .string()
      .nullable()
      .meta({ description: 'How you will know the goal is reached.' }),
    targetValue: z.number().nullable().meta({ description: 'Measurable target amount.' }),
    targetUnit: z.string().nullable(),
    startDate: localDate('First local date (inclusive).'),
    targetDate: localDate('Local date you aim for; `null` = no deadline.').nullable(),
    priority: z.enum(GOAL_PRIORITIES),
    status: z.enum(GOAL_STATUSES),
    visibility: z.enum(GOAL_VISIBILITIES).meta({
      description: 'Always `private`: goals are never shared (sharing does not exist yet).',
    }),
    completedAt: instant('When it became `completed`; `null` otherwise.').nullable(),
    version: z
      .int()
      .min(1)
      .meta({ description: 'Send as `expectedVersion` to write conditionally.' }),
    archivedAt: instant('When archived (read-only); `null` = active.').nullable(),
    deletedAt: instant(
      `When deleted; restorable for ${GOAL_DELETED_RESTORE_DAYS} days. \`null\` = not deleted.`,
    ).nullable(),
    createdAt: instant('Created (UTC).'),
    updatedAt: instant('Last changed (UTC).'),
  }),
  { id: 'Goal', description: 'One of your goals.' },
);

export const goalListSchema = component(
  z.strictObject({
    data: z.array(goalSchema),
    truncated: z.boolean().meta({ description: `More than ${GOAL_LIST_MAX} goals matched.` }),
  }),
  { id: 'GoalList', description: `Your goals (at most ${GOAL_LIST_MAX}), in the order asked for.` },
);

export const goalNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'GoalNotFoundError',
    description:
      '404 `NOT_FOUND`: the goal (or the `categoryId` given) is not one of yours — missing, deleted or someone else’s look the same.',
  },
);

export const goalConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['VERSION_CONFLICT', 'GOAL_ARCHIVED']),
    z.strictObject({ currentVersion: z.int().min(1).optional() }).optional(),
  ),
  {
    id: 'GoalConflictError',
    description:
      '409: `VERSION_CONFLICT` (the goal is no longer `expectedVersion`; `details.currentVersion`) or `GOAL_ARCHIVED` (archived goals are read-only; restore first).',
  },
);
