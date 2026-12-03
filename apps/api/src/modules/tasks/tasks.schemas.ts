import { z } from 'zod';
import {
  RECURRENCE_FREQUENCIES,
  RECURRENCE_LIMITS,
  TASK_REMINDERS_MAX,
  TASK_CHECKLIST_MAX,
  TASK_DELETED_RESTORE_DAYS,
  TASK_LIST_MAX,
  TASK_PRIORITIES,
  TASK_QUADRANTS,
  TASK_STATUSES,
  TASK_SUBTASKS_MAX,
  TASK_TAGS_PER_TASK_MAX,
  TASK_TAGS_PER_USER_MAX,
} from '@habit/shared-types';
import {
  recurrencePreviewSchema,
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

const RECURRENCE_NOTE =
  ' `recurrence` (top-level tasks with a due or start date only): a rule (RRULE subset as JSON, ' +
  'see `RecurrenceRule`); completing or cancelling the open occurrence creates the next one as ' +
  `a new task. \`reminders\`: at most ${TASK_REMINDERS_MAX} definitions (stored only; nothing ` +
  'is sent yet); `before_due` needs a due date.';

export const taskCreateBodySchema = taskCreateSchema.meta({
  description:
    'A new task. `parentId` makes it a subtask of one of your top-level tasks (one level only, ' +
    `at most ${TASK_SUBTASKS_MAX} per task; fixed afterwards). \`categoryId\` is one of your ` +
    'categories (the same list as habits and goals). `dueDate` must not be before `startDate` ' +
    '(local dates). Durations are whole minutes. `tags` are names (at most ' +
    `${TASK_TAGS_PER_TASK_MAX}, case-insensitive; new names create tags, at most ` +
    `${TASK_TAGS_PER_USER_MAX} per user). \`checklist\` at most ${TASK_CHECKLIST_MAX} items. ` +
    'Defaults: status `todo`, priority `medium`, unclassified (`urgent`/`important` `null`; set both ' +
    'or neither). `goalId` links a top-level task to one of your ' +
    'goals that is not archived (409 `GOAL_ARCHIVED`) or deleted (404); subtasks count through ' +
    'their parent and cannot carry one (400).' +
    RECURRENCE_NOTE,
});

export const taskUpdateBodySchema = taskUpdateSchema.meta({
  description:
    'Any non-empty subset of the fields; `null` clears an optional one; `tags` replaces the set. ' +
    'The due/start date rule is checked on the task after the edit. A status of `completed` sets ' +
    '`completedAt`; leaving it clears it. `expectedVersion` (optional): the task `version` you ' +
    'last saw (409 `VERSION_CONFLICT` if it changed — unless the edit changes nothing). ' +
    '`goalId` as on create; `null` unlinks (allowed while the goal is archived). `recurrence`: ' +
    'a rule starts the series — on a task already in one it replaces the rule from this ' +
    'occurrence on ("this and future"); `null` stops the series. `reminders` replaces the list. ' +
    '`urgent`/`important` move the task between Eisenhower quadrants (both `null` = unclassified; ' +
    'the task after the edit must have both or neither).' +
    RECURRENCE_NOTE,
});

export const recurrencePreviewBodySchema = recurrencePreviewSchema.meta({
  description: `A rule and its anchor (local date): answers the next \`count\` (1..${RECURRENCE_LIMITS.previewMax}, default 5) occurrences, after \`after\` when given.`,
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

const recurrenceRuleOutputSchema = component(
  z.strictObject({
    frequency: z.enum(RECURRENCE_FREQUENCIES),
    interval: z.int().min(1).max(RECURRENCE_LIMITS.intervalMax),
    weekdays: z
      .array(z.int().min(1).max(7))
      .nullable()
      .meta({ description: 'Weekly: ISO weekdays (1 = Monday).' }),
    monthDays: z
      .array(z.int().min(-31).max(31))
      .nullable()
      .meta({ description: 'Monthly/yearly: days of the month; negative = from the end.' }),
    ordinalWeekdays: z
      .array(z.strictObject({ weekday: z.int().min(1).max(7), ordinal: z.int().min(-5).max(5) }))
      .nullable()
      .meta({ description: 'Monthly/yearly: "2nd Monday" = {weekday 1, ordinal 2}; -1 = last.' }),
    month: z.int().min(1).max(12).nullable().meta({ description: 'Yearly: the month.' }),
    weekStart: z.enum(['saturday', 'sunday', 'monday']),
    calendar: z.enum(['gregorian', 'solar_hijri']),
    count: z.int().min(1).max(RECURRENCE_LIMITS.countMax).nullable(),
    until: localDate('Last possible occurrence (inclusive).').nullable(),
  }),
  {
    id: 'RecurrenceRule',
    description:
      'An RFC 5545 RRULE subset as JSON. Occurrences are local dates counted from the anchor; ' +
      'days a month lacks are skipped, never moved.',
  },
);

const taskRecurrenceSchema = component(
  z.strictObject({
    seriesId: z.uuid(),
    rule: recurrenceRuleOutputSchema,
    anchorDate: localDate('Where the series counts from.'),
    occurrenceDate: localDate('The occurrence this task stands for.'),
    active: z.boolean().meta({
      description: 'Completing or cancelling this task creates the next occurrence.',
    }),
    nextOccurrenceDate: localDate(
      'The next occurrence in the schedule (occurrences already past when the task is closed are skipped); `null` = none.',
    ).nullable(),
    rrule: z
      .string()
      .nullable()
      .meta({ description: 'The rule as RRULE text; `null` for Solar Hijri months.' }),
  }),
  { id: 'TaskRecurrence', description: 'The recurrence series of a task.' },
);

const taskReminderOutputSchema = component(
  z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('before_due'),
      daysBefore: z.int().min(0).max(30),
      time: z.string().meta({ description: 'Local HH:MM in your profile time zone.' }),
    }),
    z.strictObject({
      kind: z.literal('on_date'),
      date: localDate('Local date.'),
      time: z.string().meta({ description: 'Local HH:MM in your profile time zone.' }),
    }),
  ]),
  { id: 'TaskReminder', description: 'A reminder definition (delivered from Phase 8).' },
);

export const recurrencePreviewResponseSchema = component(
  z.strictObject({
    dates: z.array(localDate('An occurrence.')),
    rrule: z.string().nullable(),
  }),
  { id: 'RecurrencePreview', description: 'The next occurrences of a rule.' },
);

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
    urgent: z.boolean().nullable().meta({
      description:
        'Eisenhower flag, set by you (never derived from the due date); `null` = unclassified.',
    }),
    important: z.boolean().nullable().meta({
      description: 'Eisenhower flag, independent of `priority`; `null` = unclassified.',
    }),
    quadrant: z.enum(TASK_QUADRANTS).nullable().meta({
      description:
        'From the flags: `do_first` (urgent + important), `schedule` (important), `delegate` (urgent), `eliminate` (neither); `null` = unclassified.',
    }),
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
    recurrence: taskRecurrenceSchema
      .nullable()
      .meta({ description: 'Its recurrence series; `null` = does not repeat.' }),
    reminders: z.array(taskReminderOutputSchema).max(TASK_REMINDERS_MAX),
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
        /** P8-03 (ADR-0069): the task as stored now, on a `VERSION_CONFLICT` of an edit. */
        current: taskSchema.optional(),
        reason: z
          .enum([
            'subtask_limit',
            'checklist_limit',
            'tag_limit',
            'parent_archived',
            'parent_deleted',
            'operation_in_progress',
          ])
          .optional(),
        limit: z.int().min(1).optional(),
      })
      .optional(),
  ),
  {
    id: 'TaskConflictError',
    description:
      '409: `VERSION_CONFLICT` (the task is no longer `expectedVersion`; `details.currentVersion`, and on an edit `details.current`: the task as stored now), `CONFLICT` with `details.reason` `operation_in_progress` (a retry with the same operation id while the first still runs), `TASK_ARCHIVED` (archived tasks are read-only; restore first), `CONFLICT` with `details.reason` (`subtask_limit`, `checklist_limit`, `tag_limit` with `details.limit`; `parent_archived` / `parent_deleted`: bring the parent back first), `ORDER_MISMATCH` (the order does not list exactly the current checklist items), `TAG_NAME_TAKEN` or `GOAL_ARCHIVED` (the `goalId` given is archived: restore the goal first).',
  },
);
