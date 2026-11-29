import { z } from 'zod';
import {
  TASK_CHECKLIST_MAX,
  TASK_DELETED_RESTORE_DAYS,
  TASK_LIST_MAX,
  TASK_PRIORITIES,
  TASK_STATUSES,
  TASK_SUBTASKS_MAX,
  TASK_TAGS_PER_TASK_MAX,
  TASK_TAGS_PER_USER_MAX,
} from '@habit/shared-types';
import {
  taskChecklistItemCreateSchema,
  taskChecklistItemUpdateSchema,
  taskChecklistOrderSchema,
  taskCreateSchema,
  taskExpectedVersionQuerySchema,
  taskListQuerySchema,
  taskTagRenameSchema,
  taskUpdateSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';
import { goalRefSchema } from '../habits/index.js';

/**
 * Schemas of the tasks routes (backlog P4-04, ADR-0040). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `tasks.test.ts`).
 */

export const taskIdParamSchema = z.uuid().meta({ description: 'Id of one of your tasks.' });
export const checklistItemIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of an item of the task’s checklist.' });
export const tagIdParamSchema = z.uuid().meta({ description: 'Id of one of your tags.' });

export const taskCreateBodySchema = taskCreateSchema.meta({
  description:
    'A new task. `parentId` makes it a subtask of one of your top-level tasks (one level only, ' +
    `at most ${TASK_SUBTASKS_MAX} per task; fixed afterwards). \`categoryId\` is one of your ` +
    'categories (the same list as habits and goals). `dueDate` must not be before `startDate` ' +
    '(local dates). Durations are whole minutes. `tags` are names (at most ' +
    `${TASK_TAGS_PER_TASK_MAX}, case-insensitive; new names create tags, at most ` +
    `${TASK_TAGS_PER_USER_MAX} per user). \`checklist\` at most ${TASK_CHECKLIST_MAX} items. ` +
    'Defaults: status `todo`, priority `medium`. `goalId` links a top-level task to one of your ' +
    'goals that is not archived (409 `GOAL_ARCHIVED`) or deleted (404); subtasks count through ' +
    'their parent and cannot carry one (400).',
});

export const taskUpdateBodySchema = taskUpdateSchema.meta({
  description:
    'Any non-empty subset of the fields; `null` clears an optional one; `tags` replaces the set. ' +
    'The due/start date rule is checked on the task after the edit. A status of `completed` sets ' +
    '`completedAt`; leaving it clears it. `expectedVersion` (optional): the task `version` you ' +
    'last saw (409 `VERSION_CONFLICT` if it changed — unless the edit changes nothing). ' +
    '`goalId` as on create; `null` unlinks (allowed while the goal is archived).',
});

export const taskListQueryParamsSchema = taskListQuerySchema;
export const taskExpectedVersionParamsSchema = taskExpectedVersionQuerySchema;
export const checklistItemCreateBodySchema = taskChecklistItemCreateSchema.meta({
  description: `A new checklist item, appended at the end (at most ${TASK_CHECKLIST_MAX} per task). \`expectedVersion\` is the task’s.`,
});
export const checklistItemUpdateBodySchema = taskChecklistItemUpdateSchema.meta({
  description: 'New title and/or done flag. `expectedVersion` is the task’s.',
});
export const checklistOrderBodySchema = taskChecklistOrderSchema.meta({
  description:
    'Every item id of the checklist exactly once, in the new order. `expectedVersion` is the task’s.',
});
export const tagRenameBodySchema = taskTagRenameSchema.meta({
  description: 'The new name (1..40 characters, unique among your tags, case-insensitive).',
});

const localDate = (description: string) => z.iso.date().meta({ description });
const instant = (description: string) => z.iso.datetime().meta({ description });
const minutes = (description: string) => z.int().min(0).nullable().meta({ description });

export const taskSchema = component(
  z.strictObject({
    id: z.uuid(),
    parentId: z
      .uuid()
      .nullable()
      .meta({ description: 'The parent task of a subtask; `null` = top-level.' }),
    categoryId: z.uuid().nullable().meta({ description: 'One of your categories; `null` = none.' }),
    goalId: z.uuid().nullable().meta({
      description: 'The goal this top-level task contributes to; always `null` for a subtask.',
    }),
    goal: goalRefSchema.nullable().meta({ description: 'The linked goal; `null` = none.' }),
    title: z.string(),
    notes: z.string().nullable(),
    status: z.enum(TASK_STATUSES),
    priority: z.enum(TASK_PRIORITIES),
    startDate: localDate('Local date you plan to start; `null` = none.').nullable(),
    dueDate: localDate('Local due date; `null` = no deadline.').nullable(),
    estimatedMinutes: minutes('Estimated duration in whole minutes.'),
    actualMinutes: minutes('Time spent in whole minutes.'),
    completedAt: instant('When it became `completed`; `null` otherwise.').nullable(),
    tags: z
      .array(z.strictObject({ id: z.uuid(), name: z.string() }))
      .meta({ description: 'Tags, by name.' }),
    checklist: z
      .array(z.strictObject({ id: z.uuid(), title: z.string(), done: z.boolean() }))
      .meta({ description: 'Checklist items in order.' }),
    subtasks: z
      .strictObject({ total: z.int().min(0), completed: z.int().min(0) })
      .meta({ description: 'Its non-deleted subtasks (always 0 for a subtask).' }),
    version: z
      .int()
      .min(1)
      .meta({ description: 'Send as `expectedVersion` to write conditionally.' }),
    archivedAt: instant('When archived (read-only); `null` = active.').nullable(),
    deletedAt: instant(
      `When deleted; restorable for ${TASK_DELETED_RESTORE_DAYS} days. \`null\` = not deleted.`,
    ).nullable(),
    createdAt: instant('Created (UTC).'),
    updatedAt: instant('Last changed (UTC).'),
  }),
  { id: 'Task', description: 'One of your tasks or subtasks.' },
);

export const taskListSchema = component(
  z.strictObject({
    data: z.array(taskSchema),
    truncated: z.boolean().meta({ description: `More than ${TASK_LIST_MAX} tasks matched.` }),
  }),
  { id: 'TaskList', description: `Your tasks (at most ${TASK_LIST_MAX}), in the order asked for.` },
);

export const taskTagSchema = component(
  z.strictObject({
    id: z.uuid(),
    name: z.string(),
    taskCount: z.int().min(0).meta({ description: 'Your non-deleted tasks carrying it.' }),
    createdAt: instant('Created (UTC).'),
  }),
  { id: 'TaskTag', description: 'One of your tags.' },
);

export const taskTagListSchema = component(z.strictObject({ data: z.array(taskTagSchema) }), {
  id: 'TaskTagList',
  description: 'Every tag of yours, by name.',
});

export const taskNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'TaskNotFoundError',
    description:
      '404 `NOT_FOUND`: the task (or the parent, category, goal, checklist item or tag given) is not one of yours — missing, deleted or someone else’s look the same.',
  },
);

export const taskConflictErrorSchema = component(
  errorEnvelopeWith(
    z.enum([
      'VERSION_CONFLICT',
      'TASK_ARCHIVED',
      'CONFLICT',
      'ORDER_MISMATCH',
      'TAG_NAME_TAKEN',
      'GOAL_ARCHIVED',
    ]),
    z
      .strictObject({
        currentVersion: z.int().min(1).optional(),
        reason: z
          .enum([
            'subtask_limit',
            'checklist_limit',
            'tag_limit',
            'parent_archived',
            'parent_deleted',
          ])
          .optional(),
        limit: z.int().min(1).optional(),
      })
      .optional(),
  ),
  {
    id: 'TaskConflictError',
    description:
      '409: `VERSION_CONFLICT` (the task is no longer `expectedVersion`; `details.currentVersion`), `TASK_ARCHIVED` (archived tasks are read-only; restore first), `CONFLICT` with `details.reason` (`subtask_limit`, `checklist_limit`, `tag_limit` with `details.limit`; `parent_archived` / `parent_deleted`: bring the parent back first), `ORDER_MISMATCH` (the order does not list exactly the current checklist items), `TAG_NAME_TAKEN` or `GOAL_ARCHIVED` (the `goalId` given is archived: restore the goal first).',
  },
);
