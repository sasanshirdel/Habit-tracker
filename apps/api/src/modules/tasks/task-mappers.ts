import type { Task, TaskStatus } from '@habit/shared-types';
import { taskQuadrantOf } from '@habit/shared-validation';
import type { Prisma } from '../../generated/prisma/client.js';
import { GOAL_REF_SELECT, fromDbDate, toGoalRef } from '../habits/index.js';
import { storedReminders, toTaskRecurrence } from './task-recurrence.js';

/** What a task read loads with each row (tags, checklist and the linked goal). */
export const TASK_INCLUDE = {
  goal: { select: GOAL_REF_SELECT },
  recurrenceSeries: true,
  tagLinks: { include: { tag: { select: { id: true, name: true, nameKey: true } } } },
  checklist: { orderBy: [{ position: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }] },
} as const satisfies Prisma.TaskInclude;

export type TaskRowWithRelations = Prisma.TaskGetPayload<{ include: typeof TASK_INCLUDE }>;

/** Non-deleted subtasks of a task: how many, and how many completed. */
export interface SubtaskCounts {
  total: number;
  completed: number;
}

export const NO_SUBTASKS: SubtaskCounts = { total: 0, completed: 0 };

/** Folds `groupBy(parentId, status)` rows into counts per parent. */
export function subtaskCountsByParent(
  groups: { parentId: string | null; status: TaskStatus; _count: { _all: number } }[],
): Map<string, SubtaskCounts> {
  const counts = new Map<string, SubtaskCounts>();
  for (const group of groups) {
    if (group.parentId === null) continue;
    const entry = counts.get(group.parentId) ?? { total: 0, completed: 0 };
    entry.total += group._count._all;
    if (group.status === 'completed') entry.completed += group._count._all;
    counts.set(group.parentId, entry);
  }
  return counts;
}

/** A `tasks` row with its relations → the API contract (P4-04, ADR-0040). */
export function toTask(row: TaskRowWithRelations, subtasks: SubtaskCounts = NO_SUBTASKS): Task {
  return {
    id: row.id,
    parentId: row.parentId,
    categoryId: row.categoryId,
    goalId: row.goalId,
    goal: toGoalRef(row.goal),
    title: row.title,
    notes: row.notes,
    status: row.status,
    priority: row.priority,
    urgent: row.urgent,
    important: row.important,
    quadrant: taskQuadrantOf(row.urgent, row.important),
    startDate: row.startDate === null ? null : fromDbDate(row.startDate),
    dueDate: row.dueDate === null ? null : fromDbDate(row.dueDate),
    estimatedMinutes: row.estimatedMinutes,
    actualMinutes: row.actualMinutes,
    completedAt: row.completedAt?.toISOString() ?? null,
    tags: row.tagLinks
      .map((link) => link.tag)
      .sort((a, b) => (a.nameKey < b.nameKey ? -1 : a.nameKey > b.nameKey ? 1 : 0))
      .map((tag) => ({ id: tag.id, name: tag.name })),
    checklist: row.checklist.map((item) => ({ id: item.id, title: item.title, done: item.done })),
    recurrence: toTaskRecurrence(row.recurrenceSeries, row.recurrenceDate),
    reminders: storedReminders(row.reminders),
    subtasks: { total: subtasks.total, completed: subtasks.completed },
    version: row.version,
    archivedAt: row.archivedAt?.toISOString() ?? null,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Status rules of tasks (P4-04, ADR-0040), pure. Every status may follow every other; only
 * `completedAt` follows the status: set when the task becomes `completed`, kept while it stays
 * completed, cleared when it leaves.
 */
export function applyTaskStatus(
  current: { status: TaskStatus; completedAt: Date | null },
  next: TaskStatus,
  now: Date,
): { status: TaskStatus; completedAt: Date | null } {
  if (next === current.status) return current;
  return { status: next, completedAt: next === 'completed' ? now : null };
}
