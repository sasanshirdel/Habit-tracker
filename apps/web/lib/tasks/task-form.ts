import type {
  RecurrenceRule,
  Task,
  TaskPriority,
  TaskReminder,
  TaskStatus,
} from '@habit/shared-types';
import {
  taskCreateSchema,
  type TaskCreateInput,
  type TaskCreateRequest,
  type TaskUpdateInput,
} from '@habit/shared-validation';
import type { FieldErrors, Resolver } from 'react-hook-form';
import { normalizeDigits } from '@/lib/habits/format';
import { sameRule } from '@/lib/tasks/recurrence';

/**
 * The create/edit task form (backlog P4-06, ADR-0043): flat fields as the inputs hold them, turned
 * into a `POST /tasks` body and checked with the shared `taskCreateSchema` — the rules the API
 * applies (ADR-0020: shared schemas, immediate feedback only). Checklist items of a new task are
 * sent with it; an existing task's checklist has its own routes.
 */
export interface TaskFormValues {
  title: string;
  notes: string;
  status: TaskStatus;
  priority: TaskPriority;
  /** On the Eisenhower matrix (P4-08); off = unclassified (both flags sent as `null`). */
  classified: boolean;
  urgent: boolean;
  important: boolean;
  startDate: string;
  dueDate: string;
  /** Typed whole minutes (Persian digits accepted); blank = none. */
  estimatedMinutes: string;
  actualMinutes: string;
  /** `''` = uncategorised. */
  categoryId: string;
  /** `''` = no goal. */
  goalId: string;
  tags: string[];
  /** Checklist of a new task (an existing task edits its checklist live). */
  checklist: { title: string; done: boolean }[];
  /** The repeat rule (P4-05); `null` = does not repeat. */
  recurrence: RecurrenceRule | null;
  /** Reminder definitions (P4-05). */
  reminders: TaskReminder[];
}

/** Form fields in visual order (the first invalid one gets focus). */
export const TASK_FORM_FIELDS = [
  'title',
  'notes',
  'status',
  'priority',
  'urgent',
  'important',
  'startDate',
  'dueDate',
  'estimatedMinutes',
  'actualMinutes',
  'categoryId',
  'goalId',
  'tags',
  'recurrence',
  'reminders',
] as const satisfies readonly (keyof TaskFormValues)[];
export type TaskFormField = (typeof TASK_FORM_FIELDS)[number];

export function defaultTaskFormValues(
  over: Partial<Pick<TaskFormValues, 'status' | 'dueDate'>> = {},
): TaskFormValues {
  return {
    title: '',
    notes: '',
    status: 'todo',
    priority: 'medium',
    classified: false,
    urgent: false,
    important: false,
    startDate: '',
    dueDate: '',
    estimatedMinutes: '',
    actualMinutes: '',
    categoryId: '',
    goalId: '',
    tags: [],
    checklist: [],
    recurrence: null,
    reminders: [],
    ...over,
  };
}

export function taskFormValuesOf(task: Task): TaskFormValues {
  return {
    title: task.title,
    notes: task.notes ?? '',
    status: task.status,
    priority: task.priority,
    classified: task.quadrant !== null,
    urgent: task.urgent === true,
    important: task.important === true,
    startDate: task.startDate ?? '',
    dueDate: task.dueDate ?? '',
    estimatedMinutes: task.estimatedMinutes === null ? '' : String(task.estimatedMinutes),
    actualMinutes: task.actualMinutes === null ? '' : String(task.actualMinutes),
    categoryId: task.categoryId ?? '',
    goalId: task.goalId ?? '',
    tags: task.tags.map((tag) => tag.name),
    checklist: [],
    recurrence: task.recurrence?.rule ?? null,
    reminders: task.reminders,
  };
}

/** A typed whole number of minutes, `null` for blank, `NaN` when unreadable. */
export function parseMinutes(input: string): number | null {
  const text = normalizeDigits(input).trim();
  if (text === '') return null;
  return /^\d+$/.test(text) ? Number(text) : Number.NaN;
}

/** The request body the form's values stand for. */
export function taskRequestOf(values: TaskFormValues, parentId: string | null): TaskCreateInput {
  return {
    title: values.title,
    notes: values.notes,
    parentId,
    status: values.status,
    priority: values.priority,
    urgent: parentId === null && values.classified ? values.urgent : null,
    important: parentId === null && values.classified ? values.important : null,
    startDate: values.startDate || null,
    dueDate: values.dueDate || null,
    estimatedMinutes: parseMinutes(values.estimatedMinutes),
    actualMinutes: parseMinutes(values.actualMinutes),
    categoryId: values.categoryId || null,
    goalId: parentId === null ? values.goalId || null : null,
    tags: values.tags,
    checklist: values.checklist,
    recurrence: parentId === null ? values.recurrence : null,
    reminders: values.reminders,
  };
}

/** Same tag set, ignoring order (the API lists tags by name). */
const sameTags = (a: readonly string[], b: readonly string[]) => {
  const key = (names: readonly string[]) => [...names].sort().join('\u0000');
  return a.length === b.length && key(a) === key(b);
};

/** The fields of `next` that differ from `task` (what an edit sends). */
export function taskChanges(task: Task, next: TaskCreateRequest): TaskUpdateInput {
  const changes: TaskUpdateInput = {};
  const set = <K extends keyof TaskUpdateInput>(key: K, value: TaskUpdateInput[K]) => {
    changes[key] = value;
  };
  if (next.title !== task.title) set('title', next.title);
  if (next.notes !== task.notes) set('notes', next.notes);
  if (next.status !== task.status) set('status', next.status);
  if (next.priority !== task.priority) set('priority', next.priority);
  if (
    task.parentId === null &&
    (next.urgent !== task.urgent || next.important !== task.important)
  ) {
    set('urgent', next.urgent);
    set('important', next.important);
  }
  if (next.startDate !== task.startDate) set('startDate', next.startDate);
  if (next.dueDate !== task.dueDate) set('dueDate', next.dueDate);
  if (next.estimatedMinutes !== task.estimatedMinutes) {
    set('estimatedMinutes', next.estimatedMinutes);
  }
  if (next.actualMinutes !== task.actualMinutes) set('actualMinutes', next.actualMinutes);
  if (next.categoryId !== task.categoryId) set('categoryId', next.categoryId);
  if (task.parentId === null && next.goalId !== task.goalId) set('goalId', next.goalId);
  if (
    !sameTags(
      next.tags,
      task.tags.map((tag) => tag.name),
    )
  ) {
    set('tags', next.tags);
  }
  if (task.parentId === null && !sameRule(task.recurrence?.rule ?? null, next.recurrence)) {
    set('recurrence', next.recurrence);
  }
  if (JSON.stringify(next.reminders) !== JSON.stringify(task.reminders)) {
    set('reminders', next.reminders);
  }
  return changes;
}

function fieldOfPath(path: readonly PropertyKey[]): TaskFormField | null {
  const head = String(path[0]);
  return (TASK_FORM_FIELDS as readonly string[]).includes(head) ? (head as TaskFormField) : null;
}

/** React Hook Form resolver for a top-level task: builds the body and runs `taskCreateSchema`. */
export const taskFormResolver: Resolver<TaskFormValues, unknown, TaskCreateRequest> = (values) =>
  resolveTaskForm(values, null);

/** The same for a subtask of `parentId` (no goal). */
export function subtaskFormResolver(
  parentId: string,
): Resolver<TaskFormValues, unknown, TaskCreateRequest> {
  return (values) => resolveTaskForm(values, parentId);
}

function resolveTaskForm(values: TaskFormValues, parentId: string | null) {
  const errors: Record<string, { type: string; message: string }> = {};
  const result = taskCreateSchema.safeParse(taskRequestOf(values, parentId));
  if (result.success) return { values: result.data, errors: {} };
  for (const issue of result.error.issues) {
    const field = fieldOfPath(issue.path);
    if (field && !(field in errors)) errors[field] = { type: issue.code, message: issue.code };
  }
  if (Object.keys(errors).length === 0) errors.root = { type: 'custom', message: 'custom' };
  return { values: {}, errors: errors as FieldErrors<TaskFormValues> };
}

/** Adds a typed tag name unless it is blank or already there (case-insensitive). */
export function addTagName(tags: readonly string[], input: string): string[] {
  const name = input.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (name === '' || tags.some((tag) => tag.toLowerCase() === name.toLowerCase())) {
    return [...tags];
  }
  return [...tags, name];
}

/** Moves item `index` one place up (`-1`) or down (`1`); out of range → unchanged copy. */
export function moveItem<T>(items: readonly T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta;
  const next = [...items];
  if (target < 0 || target >= items.length || index < 0 || index >= items.length) return next;
  [next[index], next[target]] = [next[target] as T, next[index] as T];
  return next;
}
