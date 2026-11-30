/**
 * Tasks (backlog P4-04, ADR-0040): the contracts of the tasks API — tasks, one level of subtasks,
 * ordered checklists, tags, priority, start/due dates, estimated and actual duration (whole
 * minutes) and notes; links to goals are P4-03 (ADR-0042), recurrence and reminder definitions
 * P4-05 (ADR-0044), views P4-06.
 */

import type { GoalRef } from './goals.js';
import type { HabitCalendar, HabitWeekStart } from './habits.js';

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

/**
 * Quadrants of the Eisenhower matrix (P4-08, ADR-0046), from the two explicit flags of a task:
 * `do_first` = urgent and important, `schedule` = important, not urgent, `delegate` = urgent, not
 * important, `eliminate` = neither. A task whose flags are `null` is unclassified (no quadrant).
 */
export const TASK_QUADRANTS = ['do_first', 'schedule', 'delegate', 'eliminate'] as const;
export type TaskQuadrant = (typeof TASK_QUADRANTS)[number];
/** The list filter `quadrant=`: a quadrant, or `unclassified` (both flags `null`). */
export const TASK_QUADRANT_FILTERS = [...TASK_QUADRANTS, 'unclassified'] as const;
export type TaskQuadrantFilter = (typeof TASK_QUADRANT_FILTERS)[number];
/** A due date at most this many days after today makes the web *suggest* urgent (never applied). */
export const TASK_URGENCY_HINT_DAYS = 2;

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

/** How often a recurring task repeats (an RFC 5545 RRULE subset, P4-05, ADR-0044). */
export const RECURRENCE_FREQUENCIES = ['daily', 'weekly', 'monthly', 'yearly'] as const;
export type RecurrenceFrequency = (typeof RECURRENCE_FREQUENCIES)[number];

/** Bounds of a recurrence rule. */
export const RECURRENCE_LIMITS = {
  intervalMax: 365,
  countMax: 1000,
  monthDaysMax: 31,
  ordinalWeekdaysMax: 10,
  /** Most dates the preview answers. */
  previewMax: 20,
} as const;

/** "The 2nd Monday" (`ordinal` 2, `weekday` 1) or "the last Friday" (-1, 5) of a month. */
export interface RecurrenceOrdinalWeekday {
  /** ISO weekday: 1 = Monday … 7 = Sunday. */
  weekday: number;
  /** 1..5 from the start of the month, -1..-5 from its end. */
  ordinal: number;
}

/**
 * When a recurring task repeats — RRULE `FREQ`, `INTERVAL`, `BYDAY`, `BYMONTHDAY`, `BYMONTH`,
 * `WKST`, `COUNT`, `UNTIL`, stored as validated JSON (every field present; `null` = not used).
 * Occurrences are local dates counted from the series anchor (the task's due date, else its start
 * date): the first occurrence is the first matching date on or after the anchor.
 * - `daily`: every `interval` days.
 * - `weekly`: `weekdays` (ISO) in every `interval`-th week; weeks start on `weekStart`.
 * - `monthly`: every `interval`-th month of `calendar`, on `monthDays` (1..31; -1 = last day,
 *   -2 = the day before …) **or** `ordinalWeekdays`. A day a month lacks (31 in April) is
 *   skipped, never moved — as habits (ADR-0029) and RFC 5545.
 * - `yearly`: every `interval`-th year, in `month` of `calendar`, on `monthDays` or
 *   `ordinalWeekdays` (29 February only in leap years).
 * At most one of `count` (occurrences in all) and `until` (last possible local date, inclusive).
 */
export interface RecurrenceRule {
  frequency: RecurrenceFrequency;
  interval: number;
  weekdays: number[] | null;
  monthDays: number[] | null;
  ordinalWeekdays: RecurrenceOrdinalWeekday[] | null;
  month: number | null;
  weekStart: HabitWeekStart;
  calendar: HabitCalendar;
  count: number | null;
  until: string | null;
}

/** The recurrence of a task in a series (P4-05, ADR-0044). */
export interface TaskRecurrence {
  /** The series all occurrences share; one open occurrence at a time. */
  seriesId: string;
  rule: RecurrenceRule;
  /** Local date the series counts its occurrences from. */
  anchorDate: string;
  /** The occurrence this task stands for (its due date — or start date — when it was created). */
  occurrenceDate: string;
  /** `false` once the series was stopped or ended: completing this task creates no next one. */
  active: boolean;
  /** The occurrence that completing (or cancelling) this task creates; `null` = none. */
  nextOccurrenceDate: string | null;
  /** The rule as RFC 5545 text (`FREQ=…`); `null` for Solar Hijri months, which RRULE lacks. */
  rrule: string | null;
}

/** Most reminders one task holds. */
export const TASK_REMINDERS_MAX = 5;
export const TASK_REMINDER_KINDS = ['before_due', 'on_date'] as const;
export type TaskReminderKind = (typeof TASK_REMINDER_KINDS)[number];

/**
 * A reminder definition (P4-05, ADR-0044). Only stored and validated here: notifications
 * (Phase 8) deliver them. `time` is a local `HH:MM` in the user's profile time zone.
 * - `before_due`: `daysBefore` (0..30) days before the due date, at `time`; needs a due date and
 *   moves with it, so every occurrence of a recurring task carries it.
 * - `on_date`: on the local `date` at `time`; not copied to later occurrences.
 */
export type TaskReminder =
  | { kind: 'before_due'; daysBefore: number; time: string }
  | { kind: 'on_date'; date: string; time: string };

/** Answer of the recurrence preview. */
export interface RecurrencePreview {
  dates: string[];
  rrule: string | null;
}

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
  /**
   * Eisenhower flags (P4-08, ADR-0046), set explicitly by the user and independent of `priority`
   * and of the due date: both `null` (unclassified) or both set.
   */
  urgent: boolean | null;
  important: boolean | null;
  /** The quadrant the two flags put the task in; `null` = unclassified. */
  quadrant: TaskQuadrant | null;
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
  /** The series this task belongs to (P4-05); `null` = not recurring (always for a subtask). */
  recurrence: TaskRecurrence | null;
  /** Reminder definitions, at most {@link TASK_REMINDERS_MAX} (delivered from Phase 8). */
  reminders: TaskReminder[];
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
