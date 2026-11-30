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
/** Eisenhower quadrants (P4-08, ADR-0046) and the list filter values. */
export const TASK_QUADRANT_VALUES = ['do_first', 'schedule', 'delegate', 'eliminate'] as const;
export const TASK_QUADRANT_FILTER_VALUES = [...TASK_QUADRANT_VALUES, 'unclassified'] as const;
export type TaskQuadrantValue = (typeof TASK_QUADRANT_VALUES)[number];
/** A due date at most this many days after today suggests "urgent" (shown, never applied). */
export const URGENCY_HINT_DAYS = 2;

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

// Eisenhower matrix (P4-08, ADR-0046) ---------------------------------------------------------

/** The quadrant of two flags; `null` while either flag is `null` (unclassified). */
export function taskQuadrantOf(
  urgent: boolean | null | undefined,
  important: boolean | null | undefined,
): TaskQuadrantValue | null {
  if (urgent === null || urgent === undefined || important === null || important === undefined) {
    return null;
  }
  if (important) return urgent ? 'do_first' : 'schedule';
  return urgent ? 'delegate' : 'eliminate';
}

/** The two flags of a quadrant; `null` (the unclassified tray) clears both. */
export function taskQuadrantFlags(quadrant: TaskQuadrantValue | null): {
  urgent: boolean | null;
  important: boolean | null;
} {
  switch (quadrant) {
    case 'do_first':
      return { urgent: true, important: true };
    case 'schedule':
      return { urgent: false, important: true };
    case 'delegate':
      return { urgent: true, important: false };
    case 'eliminate':
      return { urgent: false, important: false };
    default:
      return { urgent: null, important: null };
  }
}

/**
 * Whether the due date suggests "urgent": due on or before `today` + {@link URGENCY_HINT_DAYS}
 * (overdue included). A hint for the UI only — classification stays explicit.
 */
export function suggestsUrgent(dueDate: string | null, today: string): boolean {
  if (dueDate === null) return false;
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const limit = new Date(Date.UTC(y, m - 1, d + URGENCY_HINT_DAYS)).toISOString().slice(0, 10);
  return dueDate <= limit;
}

export const EISENHOWER_BOTH_MESSAGE = 'Set urgent and important together, or clear both';

// Recurrence and reminders (P4-05, ADR-0044) ------------------------------------------------

export const RECURRENCE_FREQUENCY_VALUES = ['daily', 'weekly', 'monthly', 'yearly'] as const;
export const RECURRENCE_WEEK_START_VALUES = ['saturday', 'sunday', 'monday'] as const;
export const RECURRENCE_CALENDAR_VALUES = ['gregorian', 'solar_hijri'] as const;
export const TASK_REMINDER_KIND_VALUES = ['before_due', 'on_date'] as const;

export const RECURRENCE_RULE_LIMITS = {
  intervalMax: 365,
  countMax: 1000,
  monthDaysMax: 31,
  ordinalWeekdaysMax: 10,
  previewMax: 20,
  remindersMax: 5,
  reminderDaysBeforeMax: 30,
} as const;

const isoWeekday = z.number().int().min(1).max(7);
const monthDay = z
  .number()
  .int()
  .min(-31)
  .max(31)
  .refine((d) => d !== 0, { message: 'Must not be 0' });
const ordinalWeekday = z.strictObject({
  weekday: isoWeekday,
  ordinal: z
    .number()
    .int()
    .min(-5)
    .max(5)
    .refine((o) => o !== 0, { message: 'Must not be 0' }),
});
const unique =
  <T>(key: (v: T) => string) =>
  (list: T[]) =>
    new Set(list.map(key)).size === list.length;

/**
 * A recurrence rule (RRULE subset as JSON). Fields a frequency does not use must be absent or
 * `null`; the output always carries every field (sorted, de-duplicated lists).
 */
export const recurrenceRuleSchema = z
  .strictObject({
    frequency: z.enum(RECURRENCE_FREQUENCY_VALUES),
    interval: z.number().int().min(1).max(RECURRENCE_RULE_LIMITS.intervalMax).default(1),
    weekdays: z
      .array(isoWeekday)
      .min(1)
      .max(7)
      .refine(unique(String), { message: 'Each weekday once' })
      .nullable()
      .default(null),
    monthDays: z
      .array(monthDay)
      .min(1)
      .max(RECURRENCE_RULE_LIMITS.monthDaysMax)
      .refine(unique(String), { message: 'Each day once' })
      .nullable()
      .default(null),
    ordinalWeekdays: z
      .array(ordinalWeekday)
      .min(1)
      .max(RECURRENCE_RULE_LIMITS.ordinalWeekdaysMax)
      .refine(
        unique((o: { ordinal: number; weekday: number }) => `${o.ordinal}/${o.weekday}`),
        { message: 'Each weekday once' },
      )
      .nullable()
      .default(null),
    month: z.number().int().min(1).max(12).nullable().default(null),
    weekStart: z.enum(RECURRENCE_WEEK_START_VALUES).default('monday'),
    calendar: z.enum(RECURRENCE_CALENDAR_VALUES).default('gregorian'),
    count: z.number().int().min(1).max(RECURRENCE_RULE_LIMITS.countMax).nullable().default(null),
    until: taskDateSchema.nullable().default(null),
  })
  .superRefine((rule, ctx) => {
    const issue = (path: string, message: string) =>
      ctx.addIssue({ code: 'custom', path: [path], message });
    if (rule.count !== null && rule.until !== null) issue('until', 'Use count or until, not both');
    const daily = rule.frequency === 'daily';
    const weekly = rule.frequency === 'weekly';
    const yearly = rule.frequency === 'yearly';
    if (weekly && rule.weekdays === null) issue('weekdays', 'Pick at least one weekday');
    if (!weekly && rule.weekdays !== null) issue('weekdays', 'Only weekly rules take weekdays');
    if (yearly && rule.month === null) issue('month', 'Pick a month');
    if (!yearly && rule.month !== null) issue('month', 'Only yearly rules take a month');
    if (daily || weekly) {
      if (rule.monthDays !== null) issue('monthDays', 'Only monthly and yearly rules take days');
      if (rule.ordinalWeekdays !== null) {
        issue('ordinalWeekdays', 'Only monthly and yearly rules take ordinal weekdays');
      }
    } else if ((rule.monthDays === null) === (rule.ordinalWeekdays === null)) {
      issue('monthDays', 'Pick days of the month or ordinal weekdays');
    }
  })
  .transform((rule) => ({
    ...rule,
    weekdays: rule.weekdays === null ? null : [...rule.weekdays].sort((a, b) => a - b),
    monthDays: rule.monthDays === null ? null : [...rule.monthDays].sort((a, b) => a - b),
  }));
export type RecurrenceRuleInput = z.input<typeof recurrenceRuleSchema>;
export type RecurrenceRuleValue = z.output<typeof recurrenceRuleSchema>;

/** A local wall-clock time `HH:MM` (00:00..23:59). */
export const localTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'Must be HH:MM' });

/** One reminder definition (stored only; delivered from Phase 8). */
export const taskReminderSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('before_due'),
    daysBefore: z.number().int().min(0).max(RECURRENCE_RULE_LIMITS.reminderDaysBeforeMax),
    time: localTimeSchema,
  }),
  z.strictObject({ kind: z.literal('on_date'), date: taskDateSchema, time: localTimeSchema }),
]);
export type TaskReminderValue = z.output<typeof taskReminderSchema>;

const reminderKey = (r: TaskReminderValue) =>
  r.kind === 'before_due' ? `b/${r.daysBefore}/${r.time}` : `d/${r.date}/${r.time}`;

/** Up to five reminders, each different. */
export const taskRemindersSchema = z
  .array(taskReminderSchema)
  .max(RECURRENCE_RULE_LIMITS.remindersMax)
  .refine(unique(reminderKey), { message: 'Each reminder once' });

export const RECURRENCE_NEEDS_DATE_MESSAGE = 'A repeating task needs a due date or a start date';
export const SUBTASK_RECURRENCE_MESSAGE = 'Only top-level tasks repeat';
export const REMINDER_NEEDS_DUE_MESSAGE = 'A reminder before the due date needs a due date';

/** Body of the recurrence preview: the next `count` occurrences from `anchorDate`. */
export const recurrencePreviewSchema = z.strictObject({
  rule: recurrenceRuleSchema,
  anchorDate: taskDateSchema,
  count: z.number().int().min(1).max(RECURRENCE_RULE_LIMITS.previewMax).default(5),
  after: taskDateSchema.optional(),
});
export type RecurrencePreviewRequest = z.output<typeof recurrencePreviewSchema>;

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
  /** Checked only when given: a recurring task needs a date (P4-05). */
  recurrence?: unknown;
  /** Checked only when given: `before_due` reminders need a due date (P4-05). */
  reminders?: readonly { kind: string }[] | null | undefined;
  /** Checked only when both are given: classified together or not at all (P4-08). */
  urgent?: boolean | null | undefined;
  important?: boolean | null | undefined;
}): TaskRuleIssue[] {
  const issues: TaskRuleIssue[] = [];
  if (
    task.urgent !== undefined &&
    task.important !== undefined &&
    (task.urgent === null) !== (task.important === null)
  ) {
    issues.push({
      path: [task.urgent === null ? 'urgent' : 'important'],
      message: EISENHOWER_BOTH_MESSAGE,
    });
  }
  if (
    typeof task.startDate === 'string' &&
    typeof task.dueDate === 'string' &&
    task.dueDate < task.startDate
  ) {
    issues.push({ path: ['dueDate'], message: 'Must not be before the start date' });
  }
  if (
    task.recurrence !== undefined &&
    task.recurrence !== null &&
    task.startDate !== undefined &&
    task.dueDate !== undefined &&
    task.startDate === null &&
    task.dueDate === null
  ) {
    issues.push({ path: ['recurrence'], message: RECURRENCE_NEEDS_DATE_MESSAGE });
  }
  if (task.dueDate === null && task.reminders?.some((r) => r.kind === 'before_due')) {
    issues.push({ path: ['reminders'], message: REMINDER_NEEDS_DUE_MESSAGE });
  }
  return issues;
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

/** An Eisenhower flag (P4-08, ADR-0046): explicit; `null` with its partner = unclassified. */
const eisenhowerFlagSchema = (what: string) =>
  z
    .boolean()
    .nullable()
    .meta({
      description: `${what}; \`null\` (together with the other flag) = not classified on the Eisenhower matrix.`,
    });
const urgentSchema = eisenhowerFlagSchema('Urgent (needs attention soon)');
const importantSchema = eisenhowerFlagSchema('Important (matters for your goals)');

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
    urgent: urgentSchema.default(null),
    important: importantSchema.default(null),
    startDate: taskDateSchema.nullable().default(null),
    dueDate: taskDateSchema.nullable().default(null),
    estimatedMinutes: taskEstimateSchema.nullable().default(null),
    actualMinutes: taskActualSchema.nullable().default(null),
    tags: taskTagNamesSchema.default([]),
    checklist: z.array(checklistInput).max(TASK_LIMITS.checklistMax).default([]),
    recurrence: recurrenceRuleSchema.nullable().default(null),
    reminders: taskRemindersSchema.default([]),
  })
  .superRefine((value, ctx) => {
    for (const issue of taskRuleIssues(value)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
    if (value.parentId !== null && value.goalId !== null) {
      ctx.addIssue({ code: 'custom', path: ['goalId'], message: SUBTASK_GOAL_MESSAGE });
    }
    if (value.parentId !== null && value.recurrence !== null) {
      ctx.addIssue({ code: 'custom', path: ['recurrence'], message: SUBTASK_RECURRENCE_MESSAGE });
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
    /** With `important`: moves the task between quadrants; both `null` = back to unclassified. */
    urgent: urgentSchema.optional(),
    important: importantSchema.optional(),
    startDate: taskDateSchema.nullable().optional(),
    dueDate: taskDateSchema.nullable().optional(),
    estimatedMinutes: taskEstimateSchema.nullable().optional(),
    actualMinutes: taskActualSchema.nullable().optional(),
    tags: taskTagNamesSchema.optional(),
    /**
     * A rule starts (or, on a task in a series, replaces from this occurrence on — "this and
     * future") the recurrence; `null` stops the series. Omitted = unchanged.
     */
    recurrence: recurrenceRuleSchema.nullable().optional(),
    /** Replaces every reminder of the task. */
    reminders: taskRemindersSchema.optional(),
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
 * Query of the task list: `state` (default `active`); filters `status`, `priority`, `quadrant`
 * (a quadrant or `unclassified`), `categoryId`
 * (an id or `none`), `goalId` (an id or `none`), `tagId`, `parentId` (an id = its subtasks, `none` = top-level tasks),
 * `dueFrom`/`dueTo` (inclusive local dates), `q` (title contains, case-insensitive); `sort`
 * (default `priority`).
 */
export const taskListQuerySchema = z
  .strictObject({
    state: z.enum(TASK_LIST_STATE_VALUES).default('active'),
    status: taskStatusSchema.optional(),
    priority: taskPrioritySchema.optional(),
    quadrant: z.enum(TASK_QUADRANT_FILTER_VALUES).optional(),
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
