import { z } from 'zod';
import {
  GOAL_DELETED_RESTORE_DAYS,
  GOAL_LINKS_MAX,
  GOAL_LIST_MAX,
  GOAL_MILESTONE_MAX,
  GOAL_PRIORITIES,
  GOAL_PROGRESS_ENTRY_KINDS,
  GOAL_PROGRESS_ENTRY_MAX,
  GOAL_PROGRESS_MEASURES,
  GOAL_STATUSES,
  GOAL_TYPES,
  GOAL_VISIBILITIES,
  HABIT_TYPE_VALUES,
  TASK_STATUSES,
} from '@habit/shared-types';
import {
  goalCreateSchema,
  goalExpectedVersionQuerySchema,
  goalListQuerySchema,
  goalMilestoneCreateSchema,
  goalMilestoneOrderSchema,
  goalMilestoneUpdateSchema,
  goalProgressEntryCreateSchema,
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

// ── Milestones and progress (backlog P4-02, ADR-0041) ───────────────────────────────────────────

export const goalMilestoneIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of the goal’s milestones.' });

const VERSION_BODY_NOTE =
  '`expectedVersion` (optional): the goal `version` you last saw (409 `VERSION_CONFLICT` if it ' +
  'changed — unless the request changes nothing).';

export const goalMilestoneCreateBodySchema = goalMilestoneCreateSchema.meta({
  description:
    `A new milestone, appended at the end (at most ${GOAL_MILESTONE_MAX} per goal). ` +
    '`targetAmount` is a cumulative amount in the goal’s unit. ' +
    VERSION_BODY_NOTE,
});

export const goalMilestoneUpdateBodySchema = goalMilestoneUpdateSchema.meta({
  description:
    'Any non-empty subset; `null` clears an optional field. `done: true` ticks the milestone ' +
    `off (sets \`completedAt\`), \`false\` clears it. ${VERSION_BODY_NOTE}`,
});

export const goalMilestoneOrderBodySchema = goalMilestoneOrderSchema.meta({
  description: `Every current milestone id exactly once, in the new order. ${VERSION_BODY_NOTE}`,
});

export const goalProgressEntryCreateBodySchema = goalProgressEntryCreateSchema.meta({
  description:
    'A new entry of the append-only history. `record`: `amount` (non-zero; negative = setback) ' +
    'on `date` (default your today; never after it). `correction`: replaces the standing entry ' +
    '`replacesId` with a new `amount` (and `date`, default the replaced entry’s). `void`: ' +
    'cancels the standing entry `replacesId`. Entries are never edited or deleted. ' +
    VERSION_BODY_NOTE,
});

export const goalMilestoneSchema = component(
  z.strictObject({
    id: z.uuid(),
    title: z.string(),
    description: z.string().nullable(),
    targetDate: localDate('Local date you aim to reach it by; `null` = none.').nullable(),
    targetAmount: z
      .number()
      .nullable()
      .meta({ description: 'Cumulative amount (goal unit) that reaches it; `null` = none.' }),
    done: z.boolean(),
    completedAt: instant('When it was ticked off; `null` unless `done`.').nullable(),
    position: z.int().min(0).meta({ description: '0-based place in the order.' }),
    amountReached: z.boolean().nullable().meta({
      description: 'The goal’s current amount has reached `targetAmount`; `null` without one.',
    }),
    createdAt: instant('Created (UTC).'),
    updatedAt: instant('Last changed (UTC).'),
  }),
  { id: 'GoalMilestone', description: 'One step towards a goal.' },
);

export const goalProgressEntrySchema = component(
  z.strictObject({
    id: z.uuid(),
    kind: z.enum(GOAL_PROGRESS_ENTRY_KINDS),
    amount: z.number().nullable().meta({ description: 'Amount added; `null` for a `void`.' }),
    date: localDate('Local date of the progress (a `void` keeps the cancelled entry’s).'),
    note: z.string().nullable(),
    replacesId: z
      .uuid()
      .nullable()
      .meta({ description: 'The entry this correction or void replaces.' }),
    replacedById: z
      .uuid()
      .nullable()
      .meta({ description: 'The later correction or void that replaced this entry.' }),
    counts: z.boolean().meta({ description: 'The amount counts (not replaced, not a void).' }),
    createdAt: instant('Recorded (UTC).'),
  }),
  { id: 'GoalProgressEntry', description: 'One entry of a goal’s append-only progress history.' },
);

export const goalProgressSummarySchema = component(
  z.strictObject({
    measure: z.enum(GOAL_PROGRESS_MEASURES).meta({
      description:
        '`amount` (target amount: sum of counting entries), `milestones` (share done) or `none`.',
    }),
    current: z.number().nullable(),
    target: z.number().nullable(),
    unit: z.string().nullable(),
    fraction: z.number().min(0).max(1).nullable(),
    percent: z.int().min(0).max(100).nullable().meta({ description: 'Rounded down.' }),
    reached: z.boolean(),
    milestonesDone: z.int().min(0),
    milestonesTotal: z.int().min(0),
    countingEntries: z.int().min(0),
  }),
  { id: 'GoalProgressSummary', description: 'Where a goal stands (computed, never stored).' },
);

export const goalProgressPointSchema = component(
  z.strictObject({ date: localDate('Local date.'), total: z.number() }),
  { id: 'GoalProgressPoint', description: 'Cumulative amount at the end of a date.' },
);

export const goalProgressSchema = component(
  z.strictObject({
    goalId: z.uuid(),
    goalVersion: z.int().min(1).meta({ description: 'Send as `expectedVersion`.' }),
    summary: goalProgressSummarySchema,
    milestones: z.array(goalMilestoneSchema).meta({ description: 'In order.' }),
    entries: z
      .array(goalProgressEntrySchema)
      .meta({ description: `Newest first (at most ${GOAL_PROGRESS_ENTRY_MAX}).` }),
    series: z.array(goalProgressPointSchema).meta({ description: 'Oldest first.' }),
  }),
  {
    id: 'GoalProgress',
    description: 'A goal’s milestones, progress history, summary and cumulative series.',
  },
);

// ── Links (backlog P4-03, ADR-0042) ─────────────────────────────────────────────────────────────

export const goalLinkedHabitSchema = component(
  z.strictObject({
    id: z.uuid(),
    name: z.string(),
    type: z.enum(HABIT_TYPE_VALUES),
    icon: z.string().nullable(),
    color: z.string().nullable(),
    version: z.int().min(1).meta({ description: 'Send as `expectedVersion` when unlinking.' }),
    archivedAt: instant('When the habit was archived; `null` = active.').nullable(),
  }),
  { id: 'GoalLinkedHabit', description: 'A habit that contributes to the goal.' },
);

export const goalLinkedTaskSchema = component(
  z.strictObject({
    id: z.uuid(),
    title: z.string(),
    status: z.enum(TASK_STATUSES),
    priority: z.enum(GOAL_PRIORITIES),
    dueDate: localDate('Local due date; `null` = none.').nullable(),
    subtasks: z
      .strictObject({ total: z.int().min(0), completed: z.int().min(0) })
      .meta({ description: 'Its non-deleted subtasks (they count through the parent).' }),
    version: z.int().min(1).meta({ description: 'Send as `expectedVersion` when unlinking.' }),
    archivedAt: instant('When the task was archived; `null` = active.').nullable(),
  }),
  { id: 'GoalLinkedTask', description: 'A top-level task that contributes to the goal.' },
);

export const goalLinksSchema = component(
  z.strictObject({
    goalId: z.uuid(),
    habits: z
      .array(goalLinkedHabitSchema)
      .meta({ description: 'Active first, then archived; in your habit order.' }),
    tasks: z
      .array(goalLinkedTaskSchema)
      .meta({ description: 'Active first, then archived; soonest due first.' }),
    taskCounts: z
      .strictObject({ total: z.int().min(0), completed: z.int().min(0) })
      .meta({ description: 'Linked tasks neither archived nor cancelled, and how many are done.' }),
    truncated: z
      .boolean()
      .meta({ description: `More than ${GOAL_LINKS_MAX} habits or tasks are linked.` }),
  }),
  { id: 'GoalLinks', description: 'The habits and tasks linked to a goal.' },
);

export const goalChildNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'GoalChildNotFoundError',
    description:
      '404 `NOT_FOUND`: the goal is not one of yours (missing, deleted or someone else’s), or the milestone / progress entry is not one of this goal’s.',
  },
);

export const goalProgressConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum([
      'VERSION_CONFLICT',
      'GOAL_ARCHIVED',
      'CONFLICT',
      'ORDER_MISMATCH',
      'GOAL_NOT_MEASURABLE',
      'PROGRESS_ENTRY_REPLACED',
    ]),
    z
      .strictObject({
        currentVersion: z.int().min(1).optional(),
        reason: z.enum(['milestone_limit', 'progress_limit']).optional(),
        limit: z.int().min(1).optional(),
        replacedById: z.uuid().optional(),
      })
      .optional(),
  ),
  {
    id: 'GoalProgressConflictError',
    description:
      '409: `VERSION_CONFLICT` (`details.currentVersion`), `GOAL_ARCHIVED` (restore first), `CONFLICT` with `details.reason` `milestone_limit` / `progress_limit` and `details.limit`, `ORDER_MISMATCH` (the order does not list exactly the current milestones), `GOAL_NOT_MEASURABLE` (progress entries need a target amount) or `PROGRESS_ENTRY_REPLACED` (the entry was already corrected or voided — `details.replacedById` — or is a void).',
  },
);

export const goalProgressRefusedErrorSchema = component(
  errorEnvelopeWith(z.literal('DATE_IN_FUTURE'), z.strictObject({ field: z.string() }).optional()),
  {
    id: 'GoalProgressRefusedError',
    description: '422 `DATE_IN_FUTURE`: the date is after your today in your profile time zone.',
  },
);
