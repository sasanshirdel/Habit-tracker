/**
 * Goals (backlog P4-01, ADR-0039): the contracts of the goals API. Milestones and progress
 * history are P4-02, links to habits and tasks P4-03 — none of them are here yet.
 */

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
