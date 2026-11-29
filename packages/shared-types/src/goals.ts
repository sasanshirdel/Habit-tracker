/**
 * Goals (backlog P4-01, ADR-0039): the contracts of the goals API; milestones and measurable
 * progress with its append-only history (P4-02, ADR-0041); links from habits and tasks (P4-03,
 * ADR-0042).
 */

import type { HabitType } from './habits.js';
import type { TaskPriority, TaskStatus } from './tasks.js';

/** Goal types of PRD §3.2 (one per goal; changeable). `custom` carries its own label. */
export const GOAL_TYPES = [
  'personal',
  'professional',
  'financial',
  'health',
  'learning',
  'outcome',
  'process',
  'numeric',
  'custom',
] as const;
export type GoalType = (typeof GOAL_TYPES)[number];

/** Priority, lowest first (the database enum has the same order, so it sorts by it). */
export const GOAL_PRIORITIES = ['low', 'medium', 'high', 'critical'] as const;
export type GoalPriority = (typeof GOAL_PRIORITIES)[number];

/**
 * Where a goal stands. Any status may follow any other (the user decides); `completedAt` is set
 * when a goal becomes `completed` and cleared when it leaves it. Archiving is separate.
 */
export const GOAL_STATUSES = [
  'not_started',
  'in_progress',
  'on_hold',
  'completed',
  'abandoned',
] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

/**
 * Who may see a goal. Only `private` exists: nothing shares goals yet (accountability is Phase 9,
 * which adds values to the enum). PRD §3.10: private goals are never shared by default.
 */
export const GOAL_VISIBILITIES = ['private'] as const;
export type GoalVisibility = (typeof GOAL_VISIBILITIES)[number];

/** Which goals a list shows: active (default), archived, or deleted and still restorable. */
export const GOAL_LIST_STATES = ['active', 'archived', 'deleted'] as const;
export type GoalListState = (typeof GOAL_LIST_STATES)[number];

/** List orders: priority (highest first), target date (soonest first, none last), newest first. */
export const GOAL_SORTS = ['priority', 'target_date', 'created'] as const;
export type GoalSort = (typeof GOAL_SORTS)[number];

/** Days a deleted goal stays restorable before the daily purge erases it (same as habits). */
export const GOAL_DELETED_RESTORE_DAYS = 30;

/** Most goals one list answer carries (`truncated` says when there are more). */
export const GOAL_LIST_MAX = 500;

export interface Goal {
  id: string;
  /** One of the user's categories (shared with habits); `null` = uncategorised. */
  categoryId: string | null;
  type: GoalType;
  /** The user's own type label when `type` is `custom`; otherwise `null`. */
  customType: string | null;
  title: string;
  description: string | null;
  /** How the user will know the goal is reached (free text). */
  successCriteria: string | null;
  /** Measurable target amount (required for `numeric` goals); `null` = none. */
  targetValue: number | null;
  /** Unit of `targetValue` ("km", "USD"); only with a target value. */
  targetUnit: string | null;
  /** First local date (inclusive). */
  startDate: string;
  /** Local date the user aims to reach the goal by; `null` = no deadline. */
  targetDate: string | null;
  priority: GoalPriority;
  status: GoalStatus;
  visibility: GoalVisibility;
  /** When the goal last became `completed`; `null` unless its status is `completed`. */
  completedAt: string | null;
  /** Optimistic-concurrency version. */
  version: number;
  /** When archived (read-only, out of the active list); `null` = active. */
  archivedAt: string | null;
  /** When deleted (restorable for {@link GOAL_DELETED_RESTORE_DAYS} days); `null` = not deleted. */
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Answer of the goal list. */
export interface GoalList {
  data: Goal[];
  /** More goals matched than {@link GOAL_LIST_MAX}. */
  truncated: boolean;
}

// ── Milestones and progress (backlog P4-02, ADR-0041) ───────────────────────────────────────────

/** Most milestones one goal holds. */
export const GOAL_MILESTONE_MAX = 50;

/** Most progress entries (corrections and voids included) one goal holds. */
export const GOAL_PROGRESS_ENTRY_MAX = 1000;

/**
 * Kinds of progress entry. History is append-only: an entry is never edited or deleted. A
 * `correction` replaces an earlier entry with new values; a `void` cancels one. An entry can be
 * replaced at most once (correct the correction to change it again).
 */
export const GOAL_PROGRESS_ENTRY_KINDS = ['record', 'correction', 'void'] as const;
export type GoalProgressEntryKind = (typeof GOAL_PROGRESS_ENTRY_KINDS)[number];

/**
 * How a goal's progress is measured: `amount` (the goal has a target amount: the sum of its
 * counting entries against it), `milestones` (no target amount: the share of milestones done), or
 * `none` (neither yet).
 */
export const GOAL_PROGRESS_MEASURES = ['amount', 'milestones', 'none'] as const;
export type GoalProgressMeasure = (typeof GOAL_PROGRESS_MEASURES)[number];

/** One step towards a goal, in the user's order. */
export interface GoalMilestone {
  id: string;
  title: string;
  description: string | null;
  /** Local date the user aims to reach it by; `null` = none. */
  targetDate: string | null;
  /** Cumulative amount (in the goal's unit) that reaches it; `null` = none. */
  targetAmount: number | null;
  /** Ticked off by the user (never automatically). */
  done: boolean;
  /** When it was last ticked off; `null` unless `done`. */
  completedAt: string | null;
  /** 0-based place in the goal's milestone order. */
  position: number;
  /** Whether the goal's current amount has reached `targetAmount`; `null` without one. */
  amountReached: boolean | null;
  createdAt: string;
  updatedAt: string;
}

/** One entry of a goal's progress history (append-only). */
export interface GoalProgressEntry {
  id: string;
  kind: GoalProgressEntryKind;
  /** Amount added (negative = a setback); `null` for a `void`. */
  amount: number | null;
  /** Local date the progress happened (a `void` carries the date of the entry it cancels). */
  date: string;
  note: string | null;
  /** The earlier entry this correction or void replaces; `null` for a `record`. */
  replacesId: string | null;
  /** The later correction or void that replaced this entry; `null` while it stands. */
  replacedById: string | null;
  /** Whether the amount counts towards the goal (not replaced, not a void). */
  counts: boolean;
  createdAt: string;
}

/** The cumulative amount at the end of a local date (one point per date with counting entries). */
export interface GoalProgressPoint {
  date: string;
  total: number;
}

/** Where a goal stands, computed from its entries and milestones. */
export interface GoalProgressSummary {
  measure: GoalProgressMeasure;
  /** Sum of the counting entries; `null` unless the goal has a target amount. */
  current: number | null;
  /** The goal's target amount (`null` = none) and its unit. */
  target: number | null;
  unit: string | null;
  /** Share reached, 0..1 (clamped); `null` when `measure` is `none`. */
  fraction: number | null;
  /** `fraction` as a whole percent, rounded down (99.9 % shows 99); `null` with it. */
  percent: number | null;
  /** The target amount is reached, or every milestone is done (`milestones` measure). */
  reached: boolean;
  milestonesDone: number;
  milestonesTotal: number;
  /** Entries whose amount counts. */
  countingEntries: number;
}

/** A goal's milestones, progress history (newest first) and its summary. */
export interface GoalProgress {
  goalId: string;
  /** The goal's version after the last write (milestone and progress writes bump it). */
  goalVersion: number;
  summary: GoalProgressSummary;
  milestones: GoalMilestone[];
  entries: GoalProgressEntry[];
  /** Cumulative totals by date, oldest first (empty without a target amount). */
  series: GoalProgressPoint[];
}

// ── Links to habits and tasks (backlog P4-03, ADR-0042) ─────────────────────────────────────────

/** Most linked habits, and separately most linked tasks, one links answer lists. */
export const GOAL_LINKS_MAX = 500;

export const GOAL_LINK_STATES = ['active', 'archived', 'deleted'] as const;
/**
 * Where a linked goal stands as seen from a habit or task: `active`, `archived` (read-only: no new
 * links) or `deleted` (in its restore window: the link is kept and comes back with the goal).
 */
export type GoalLinkState = (typeof GOAL_LINK_STATES)[number];

/** The goal a habit or task contributes to, as habit and task reads carry it. */
export interface GoalRef {
  id: string;
  title: string;
  status: GoalStatus;
  state: GoalLinkState;
}

/** A habit linked to a goal, as the goal page lists it. */
export interface GoalLinkedHabit {
  id: string;
  name: string;
  type: HabitType;
  icon: string | null;
  color: string | null;
  /** Habit `version`, for `expectedVersion` when unlinking from the goal page. */
  version: number;
  /** When the habit was archived; `null` = active. Deleted habits are not listed. */
  archivedAt: string | null;
}

/** A task linked to a goal, as the goal page lists it. */
export interface GoalLinkedTask {
  id: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string | null;
  /** Its non-deleted subtasks (they count through the parent). */
  subtasks: { total: number; completed: number };
  /** Task `version`, for `expectedVersion` when unlinking from the goal page. */
  version: number;
  /** When the task was archived; `null` = active. Deleted tasks are not listed. */
  archivedAt: string | null;
}

/**
 * What contributes to a goal: its linked habits and tasks (not deleted), active ones first, and
 * the task completion count. Linking happens on the habit or task (`goalId`).
 */
export interface GoalLinks {
  goalId: string;
  habits: GoalLinkedHabit[];
  tasks: GoalLinkedTask[];
  /**
   * Linked tasks that are neither archived nor cancelled (`total`) and how many of those are
   * completed. Computed by the API, never by the client.
   */
  taskCounts: { total: number; completed: number };
  /** More habits, or more tasks, are linked than {@link GOAL_LINKS_MAX}. */
  truncated: boolean;
}
