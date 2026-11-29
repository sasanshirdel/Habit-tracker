import { z } from 'zod';
import {
  HABIT_DATE_MAX,
  HABIT_DATE_MIN,
  habitDateSchema,
  multiLineText,
  singleLineText,
} from './habits.js';

/**
 * Input rules of tasks (backlog P4-04, ADR-0040), shared by the API and the (P4-06) web forms. The
 * value lists repeat `@habit/shared-types` (this package does not depend on it; a test in the API
 * keeps them equal).
 */
export const TASK_STATUS_VALUES = ['todo', 'in_progress', 'completed', 'cancelled'] as const;
export const TASK_PRIORITY_VALUES = ['low', 'medium', 'high', 'critical'] as const;
export const TASK_LIST_STATE_VALUES = ['active', 'archived', 'deleted'] as const;
export const TASK_SORT_VALUES = ['priority', 'due_date', 'created'] as const;

export const TASK_LIMITS = {
  titleMaxLength: 200,
  notesMaxLength: 5000,
  checklistItemMaxLength: 200,
  tagNameMaxLength: 40,
  /** Durations are whole minutes: up to 100,000 (about 69 days). */
  minutesMax: 100_000,
  tagsPerTaskMax: 50,
  checklistMax: 100,
  searchMaxLength: 100,
  dateMin: HABIT_DATE_MIN,
  dateMax: HABIT_DATE_MAX,
} as const;

export const taskStatusSchema = z.enum(TASK_STATUS_VALUES);
export const taskPrioritySchema = z.enum(TASK_PRIORITY_VALUES);
/** Task title, 1..200 characters after normalisation. */
export const taskTitleSchema = singleLineText(TASK_LIMITS.titleMaxLength);
/** Notes, up to 5000 characters; blank → `null`. */
export const taskNotesSchema = multiLineText(TASK_LIMITS.notesMaxLength, true)
  .nullable()
  .transform((v) => v ?? null);
/** A task date: a local `YYYY-MM-DD` between 2000-01-01 and 2099-12-31. */
export const taskDateSchema = habitDateSchema;
/** Estimated duration: whole minutes, 1..100,000. */
export const taskEstimateSchema = z.number().int().min(1).max(TASK_LIMITS.minutesMax);
/** Actual duration: whole minutes, 0..100,000. */
export const taskActualSchema = z.number().int().min(0).max(TASK_LIMITS.minutesMax);
/** A tag name, 1..40 characters after normalisation (compared case-insensitively). */
export const taskTagNameSchema = singleLineText(TASK_LIMITS.tagNameMaxLength);
/** A checklist item, 1..200 characters. */
export const taskChecklistTitleSchema = singleLineText(TASK_LIMITS.checklistItemMaxLength);

/** The case-insensitive key of a (normalised) tag name; unique per user. */
export function taskTagKey(name: string): string {
  return name.toLowerCase();
}

/** Up to 50 tag names; duplicates (case-insensitive) collapse to the first spelling. */
export const taskTagNamesSchema = z
  .array(taskTagNameSchema)
  .max(TASK_LIMITS.tagsPerTaskMax)
  .transform((names) => {
    const seen = new Set<string>();
    return names.filter((name) => {
      const key = taskTagKey(name);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });

const expectedVersionSchema = z.number().int().min(1);

/** A field-level problem of a task as a whole (also applied by the API to merged edits). */
export interface TaskRuleIssue {
  path: [string];
  message: string;
}

/** The due date is not before the start date. Fields that are `undefined`/`null` are not checked. */
export function taskRuleIssues(task: {
  startDate?: string | null | undefined;
  dueDate?: string | null | undefined;
}): TaskRuleIssue[] {
  if (
    typeof task.startDate === 'string' &&
    typeof task.dueDate === 'string' &&
    task.dueDate < task.startDate
  ) {
    return [{ path: ['dueDate'], message: 'Must not be before the start date' }];
  }
  return [];
}

const checklistInput = z.strictObject({
  title: taskChecklistTitleSchema,
  done: z.boolean().default(false),
});

/** Why a subtask cannot carry `goalId` (it counts towards its parent's goal). */
export const SUBTASK_GOAL_MESSAGE = 'A subtask counts towards its parent task’s goal';

/**
 * The goal a top-level task contributes to (P4-03, ADR-0042): one of the user's goals that is not
 * archived or deleted, or `null`. Subtasks carry none: they count through their parent.
 */
const taskGoalIdSchema = z.uuid().nullable().meta({
  description:
    'One of your goals (not archived, not deleted) this top-level task contributes to; `null` = none. Subtasks cannot have one.',
});

/**
 * A new task or subtask (`parentId` = one of the user's top-level tasks; fixed afterwards).
 * Defaults: status `todo`, priority `medium`, no dates, no durations, no tags, empty checklist.
 */
export const taskCreateSchema = z
  .strictObject({
    title: taskTitleSchema,
    notes: taskNotesSchema.default(null),
    parentId: z.uuid().nullable().default(null),
    categoryId: z.uuid().nullable().default(null),
    goalId: taskGoalIdSchema.default(null),
    status: taskStatusSchema.default('todo'),
    priority: taskPrioritySchema.default('medium'),
    startDate: taskDateSchema.nullable().default(null),
    dueDate: taskDateSchema.nullable().default(null),
    estimatedMinutes: taskEstimateSchema.nullable().default(null),
    actualMinutes: taskActualSchema.nullable().default(null),
    tags: taskTagNamesSchema.default([]),
    checklist: z.array(checklistInput).max(TASK_LIMITS.checklistMax).default([]),
  })
  .superRefine((value, ctx) => {
    for (const issue of taskRuleIssues(value)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
    if (value.parentId !== null && value.goalId !== null) {
      ctx.addIssue({ code: 'custom', path: ['goalId'], message: SUBTASK_GOAL_MESSAGE });
    }
  });
export type TaskCreateInput = z.input<typeof taskCreateSchema>;
export type TaskCreateRequest = z.output<typeof taskCreateSchema>;

/**
 * An edit of a task: any non-empty subset of the fields (status included); `null` clears an
 * optional one; `tags` replaces the whole set. The parent is fixed; the checklist has its own
 * routes. The API re-checks {@link taskRuleIssues} on the merged task. `expectedVersion`
 * (optional) refuses the edit with `VERSION_CONFLICT` if the task changed meanwhile — unless the
 * edit changes nothing.
 */
export const taskUpdateSchema = z
  .strictObject({
    title: taskTitleSchema.optional(),
    notes: taskNotesSchema.optional(),
    categoryId: z.uuid().nullable().optional(),
    goalId: taskGoalIdSchema.optional(),
    status: taskStatusSchema.optional(),
    priority: taskPrioritySchema.optional(),
    startDate: taskDateSchema.nullable().optional(),
    dueDate: taskDateSchema.nullable().optional(),
    estimatedMinutes: taskEstimateSchema.nullable().optional(),
    actualMinutes: taskActualSchema.nullable().optional(),
    tags: taskTagNamesSchema.optional(),
    expectedVersion: expectedVersionSchema.optional(),
  })
  .refine(
    (value) =>
      Object.entries(value).some(([key, v]) => v !== undefined && key !== 'expectedVersion'),
    { message: 'Change at least one field' },
  )
  .superRefine((value, ctx) => {
    for (const issue of taskRuleIssues(value)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  });
export type TaskUpdateInput = z.input<typeof taskUpdateSchema>;
export type TaskUpdateRequest = z.output<typeof taskUpdateSchema>;

/**
 * Query of the task list: `state` (default `active`); filters `status`, `priority`, `categoryId`
 * (an id or `none`), `goalId` (an id or `none`), `tagId`, `parentId` (an id = its subtasks, `none` = top-level tasks),
 * `dueFrom`/`dueTo` (inclusive local dates), `q` (title contains, case-insensitive); `sort`
 * (default `priority`).
 */
export const taskListQuerySchema = z
  .strictObject({
    state: z.enum(TASK_LIST_STATE_VALUES).default('active'),
    status: taskStatusSchema.optional(),
    priority: taskPrioritySchema.optional(),
    categoryId: z.union([z.uuid(), z.literal('none')]).optional(),
    goalId: z.union([z.uuid(), z.literal('none')]).optional(),
    tagId: z.uuid().optional(),
    parentId: z.union([z.uuid(), z.literal('none')]).optional(),
    dueFrom: taskDateSchema.optional(),
    dueTo: taskDateSchema.optional(),
    q: z.string().trim().min(1).max(TASK_LIMITS.searchMaxLength).optional(),
    sort: z.enum(TASK_SORT_VALUES).default('priority'),
  })
  .refine((v) => v.dueFrom === undefined || v.dueTo === undefined || v.dueFrom <= v.dueTo, {
    message: 'Must not be before dueFrom',
    path: ['dueTo'],
  });
export type TaskListQuery = z.output<typeof taskListQuerySchema>;

/** `?expectedVersion=` of archive / restore / delete / undelete and checklist deletes. */
export const taskExpectedVersionQuerySchema = z.strictObject({
  expectedVersion: z.coerce.number().int().min(1).optional(),
});
export type TaskExpectedVersionQuery = z.output<typeof taskExpectedVersionQuerySchema>;

/** A new checklist item, appended at the end. `expectedVersion` is the task's. */
export const taskChecklistItemCreateSchema = z.strictObject({
  title: taskChecklistTitleSchema,
  done: z.boolean().default(false),
  expectedVersion: expectedVersionSchema.optional(),
});
export type TaskChecklistItemCreateRequest = z.output<typeof taskChecklistItemCreateSchema>;

/** An edit of a checklist item (title and/or done). `expectedVersion` is the task's. */
export const taskChecklistItemUpdateSchema = z
  .strictObject({
    title: taskChecklistTitleSchema.optional(),
    done: z.boolean().optional(),
    expectedVersion: expectedVersionSchema.optional(),
  })
  .refine((v) => v.title !== undefined || v.done !== undefined, {
    message: 'Change at least one field',
  });
export type TaskChecklistItemUpdateRequest = z.output<typeof taskChecklistItemUpdateSchema>;

/** The new order of a task's checklist: every item id exactly once. */
export const taskChecklistOrderSchema = z.strictObject({
  itemIds: z
    .array(z.uuid())
    .max(TASK_LIMITS.checklistMax)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      message: 'Each item exactly once',
    }),
  expectedVersion: expectedVersionSchema.optional(),
});
export type TaskChecklistOrderRequest = z.output<typeof taskChecklistOrderSchema>;

/** Rename of a tag (unique per user, case-insensitive). */
export const taskTagRenameSchema = z.strictObject({ name: taskTagNameSchema });
export type TaskTagRenameRequest = z.output<typeof taskTagRenameSchema>;
