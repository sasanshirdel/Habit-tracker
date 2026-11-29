/**
 * Tasks (backlog P4-04, ADR-0040): the contracts of the tasks API — tasks, one level of subtasks,
 * ordered checklists, tags, priority, start/due dates, estimated and actual duration (whole
 * minutes) and notes; links to goals are P4-03 (ADR-0042), recurrence P4-05, views P4-06.
 */

import type { GoalRef } from './goals.js';

/**
 * Where a task stands (PRD §3.3). Any status may follow any other (the user decides);
 * `completedAt` is set when a task becomes `completed` and cleared when it leaves it. The PRD's
 * fifth status, Archived, is the separate `archivedAt` lifecycle state (archive / restore), so an
 * archived task keeps the status it had.
 */
export const TASK_STATUSES = ['todo', 'in_progress', 'completed', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/** Priority, lowest first (the database enum has the same order, so it sorts by it). */
export const TASK_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

/** Which tasks a list shows: active (default), archived, or deleted and still restorable. */
export const TASK_LIST_STATES = ['active', 'archived', 'deleted'] as const;
export type TaskListState = (typeof TASK_LIST_STATES)[number];

/** List orders: priority (highest first), due date (soonest first, none last), newest first. */
export const TASK_SORTS = ['priority', 'due_date', 'created'] as const;
export type TaskSort = (typeof TASK_SORTS)[number];

/** Days a deleted task stays restorable before the daily purge erases it (same as habits/goals). */
export const TASK_DELETED_RESTORE_DAYS = 30;
/** Most tasks one list answer carries (`truncated` says when there are more). */
export const TASK_LIST_MAX = 500;
/** Most subtasks under one task (deleted ones still restorable included). */
export const TASK_SUBTASKS_MAX = 100;
/** Most checklist items in one task. */
export const TASK_CHECKLIST_MAX = 100;
/** Most tags on one task. */
export const TASK_TAGS_PER_TASK_MAX = 50;
/** Most tags one user keeps. */
export const TASK_TAGS_PER_USER_MAX = 500;

/** A tag as carried on a task. */
export interface TaskTagRef {
  id: string;
  name: string;
}

/** One checklist item; a task's `checklist` is in the user's order. */
export interface TaskChecklistItem {
  id: string;
  title: string;
  done: boolean;
}

export interface Task {
  id: string;
  /** The parent task when this is a subtask (one level only); `null` = top-level task. */
  parentId: string | null;
  /** One of the user's categories (shared with habits and goals); `null` = uncategorised. */
  categoryId: string | null;
  /** The goal this top-level task contributes to (P4-03); always `null` for a subtask. */
  goalId: string | null;
  /** The linked goal: title and state, also while it is archived or deleted. */
  goal: GoalRef | null;
  title: string;
  /** Free-form notes; `null` = none. */
  notes: string | null;
  status: TaskStatus;
  priority: TaskPriority;
  /** Local date the user plans to start; `null` = none. */
  startDate: string | null;
  /** Local date the task is due; never before `startDate`; `null` = no deadline. */
  dueDate: string | null;
  /** Estimated duration in whole minutes; `null` = no estimate. */
  estimatedMinutes: number | null;
  /** Time actually spent in whole minutes; `null` = not recorded. */
  actualMinutes: number | null;
  /** When the task last became `completed`; `null` unless its status is `completed`. */
  completedAt: string | null;
  /** Tags, by name (case-insensitive order). */
  tags: TaskTagRef[];
  /** Checklist items in order. */
  checklist: TaskChecklistItem[];
  /** Subtasks of this task that are not deleted (always 0 for a subtask). */
  subtasks: { total: number; completed: number };
  /** Optimistic-concurrency version (checklist changes count too). */
  version: number;
  /** When archived (read-only, out of the active list); `null` = active. */
  archivedAt: string | null;
  /** When deleted (restorable for {@link TASK_DELETED_RESTORE_DAYS} days); `null` = not deleted. */
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Answer of the task list. */
export interface TaskList {
  data: Task[];
  /** More tasks matched than {@link TASK_LIST_MAX}. */
  truncated: boolean;
}

/** One of the user's tags with how many tasks carry it. */
export interface TaskTag {
  id: string;
  name: string;
  taskCount: number;
  createdAt: string;
}

/** Answer of the tag list (every tag of the user, by name). */
export interface TaskTagList {
  data: TaskTag[];
}
