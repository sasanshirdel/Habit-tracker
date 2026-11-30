/**
 * Planner (backlog P4-07, ADR-0045): the contracts of the planner API — time blocks on local dates
 * (minutes since local midnight in the user's profile time zone, never crossing midnight),
 * available hours per weekday, and the conflicts the pure engine flags (never refuses).
 */

import type { TaskStatus } from './tasks.js';

/** What a block is: work on a task, a focus session, a break, or an event (meeting, errand…). */
export const PLANNER_BLOCK_KINDS = ['task', 'focus', 'break', 'event'] as const;
export type PlannerBlockKind = (typeof PLANNER_BLOCK_KINDS)[number];

/** Conflicts the planner flags (ADR-0045 §4); none of them stops a block from being saved. */
export const PLANNER_CONFLICT_TYPES = [
  'overlap',
  'buffer_overlap',
  'outside_availability',
  'over_capacity',
  'past_due',
] as const;
export type PlannerConflictType = (typeof PLANNER_CONFLICT_TYPES)[number];

export const PLANNER_LIMITS = {
  /** Most days one `GET /planner` answers (from..to inclusive). */
  rangeMaxDays: 14,
  /** Most blocks on one local date. */
  blocksPerDayMax: 50,
  /** Most minutes of one buffer. */
  bufferMaxMinutes: 240,
  titleMaxLength: 200,
  notesMaxLength: 2000,
} as const;

/** Available hours when the user has not set any: 09:00–17:00 every day (ADR-0045 §3). */
export const PLANNER_DEFAULT_WINDOW = { startMinute: 540, endMinute: 1020 } as const;

/** The task a block works on, as the planner shows it. */
export interface PlannerTaskRef {
  id: string;
  title: string;
  status: TaskStatus;
  dueDate: string | null;
  estimatedMinutes: number | null;
  /** `active`, `archived`, or `deleted` (still restorable; a purged task unlinks the block). */
  state: 'active' | 'archived' | 'deleted';
}

export interface PlannerBlock {
  id: string;
  /** Local date (`YYYY-MM-DD`) in the profile time zone. */
  date: string;
  /** Minutes since local midnight, 0..1439. */
  startMinute: number;
  /** Minutes since local midnight, after `startMinute`, at most 1440 (midnight). */
  endMinute: number;
  kind: PlannerBlockKind;
  /** The block's own title (a task block keeps the task's title from when it was planned). */
  title: string;
  notes: string | null;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  /** The linked task (task blocks only); `null` once the task was purged. */
  taskId: string | null;
  task: PlannerTaskRef | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** One weekday's available hours; `startMinute`/`endMinute` both `null` = not available. */
export interface PlannerAvailabilityDay {
  /** ISO weekday: 1 = Monday … 7 = Sunday. */
  weekday: number;
  startMinute: number | null;
  endMinute: number | null;
}

export interface PlannerAvailability {
  /** All seven weekdays, Monday first. */
  days: PlannerAvailabilityDay[];
  /** `true` while the user has not saved any (the defaults apply). */
  isDefault: boolean;
}

export interface PlannerConflict {
  type: PlannerConflictType;
  date: string;
  /** The blocks involved (none for `over_capacity`, which is about the day). */
  blockIds: string[];
}

export interface PlannerDay {
  date: string;
  weekday: number;
  /** The available window of that day, `null` = not available. */
  startMinute: number | null;
  endMinute: number | null;
  availableMinutes: number;
  /** Durations plus buffers of the day's blocks. */
  plannedMinutes: number;
  freeMinutes: number;
  overCapacity: boolean;
}

/** `GET /planner`: the days asked for, their blocks, availability and conflicts. */
export interface PlannerView {
  from: string;
  to: string;
  /** Today in the profile time zone. */
  today: string;
  timeZone: string;
  days: PlannerDay[];
  blocks: PlannerBlock[];
  conflicts: PlannerConflict[];
  availability: PlannerAvailability;
}
