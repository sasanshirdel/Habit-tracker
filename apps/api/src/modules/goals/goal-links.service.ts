import { Injectable } from '@nestjs/common';
import {
  GOAL_LINKS_MAX,
  type GoalLinkedHabit,
  type GoalLinkedTask,
  type GoalLinks,
} from '@habit/shared-types';
import { PrismaService } from '../../database/index.js';
import { fromDbDate } from '../habits/index.js';
import { GoalNotFoundError } from './goal.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Task completion count of a goal (P4-03, ADR-0042), pure: linked tasks that are neither archived
 * nor cancelled, and how many of those are completed.
 */
export function goalTaskCounts(tasks: readonly Pick<GoalLinkedTask, 'status' | 'archivedAt'>[]): {
  total: number;
  completed: number;
} {
  const counted = tasks.filter((t) => t.archivedAt === null && t.status !== 'cancelled');
  return {
    total: counted.length,
    completed: counted.filter((t) => t.status === 'completed').length,
  };
}

/**
 * What contributes to a goal (backlog P4-03, ADR-0042): the user's habits and top-level tasks
 * whose `goal_id` names it. Deleted habits and tasks are left out (they come back with their link
 * when undeleted); archived ones are listed after the active ones, flagged. The goal itself may be
 * archived (read-only) but not deleted (404, like someone else's goal). Links are written on the
 * habit or task (`goalId` on create and edit), never here.
 */
@Injectable()
export class GoalLinksService {
  constructor(private readonly prisma: PrismaService) {}

  async links(userId: string, goalId: string): Promise<GoalLinks> {
    if (!UUID.test(goalId)) throw new GoalNotFoundError();
    const id = goalId.toLowerCase();
    return this.prisma.$transaction(async (tx) => {
      const goal = await tx.goal.findFirst({
        where: { id, userId, deletedAt: null },
        select: { id: true },
      });
      if (!goal) throw new GoalNotFoundError();
      const habitRows = await tx.habit.findMany({
        where: { userId, goalId: id, deletedAt: null },
        orderBy: [
          { archivedAt: { sort: 'asc', nulls: 'first' } },
          { position: 'asc' },
          { id: 'asc' },
        ],
        take: GOAL_LINKS_MAX + 1,
      });
      const taskRows = await tx.task.findMany({
        where: { userId, goalId: id, deletedAt: null, parentId: null },
        orderBy: [
          { archivedAt: { sort: 'asc', nulls: 'first' } },
          { dueDate: { sort: 'asc', nulls: 'last' } },
          { createdAt: 'asc' },
          { id: 'asc' },
        ],
        take: GOAL_LINKS_MAX + 1,
      });
      const habitsPage = habitRows.slice(0, GOAL_LINKS_MAX);
      const tasksPage = taskRows.slice(0, GOAL_LINKS_MAX);
      const parentIds = tasksPage.map((t) => t.id);
      const groups =
        parentIds.length === 0
          ? []
          : await tx.task.groupBy({
              by: ['parentId', 'status'],
              where: { userId, parentId: { in: parentIds }, deletedAt: null },
              _count: { _all: true },
            });
      const subtasks = new Map<string, { total: number; completed: number }>();
      for (const group of groups) {
        if (group.parentId === null) continue;
        const entry = subtasks.get(group.parentId) ?? { total: 0, completed: 0 };
        entry.total += group._count._all;
        if (group.status === 'completed') entry.completed += group._count._all;
        subtasks.set(group.parentId, entry);
      }
      const habits: GoalLinkedHabit[] = habitsPage.map((row) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        icon: row.icon,
        color: row.color,
        version: row.version,
        archivedAt: row.archivedAt?.toISOString() ?? null,
      }));
      const tasks: GoalLinkedTask[] = tasksPage.map((row) => ({
        id: row.id,
        title: row.title,
        status: row.status,
        priority: row.priority,
        dueDate: row.dueDate === null ? null : fromDbDate(row.dueDate),
        subtasks: subtasks.get(row.id) ?? { total: 0, completed: 0 },
        version: row.version,
        archivedAt: row.archivedAt?.toISOString() ?? null,
      }));
      return {
        goalId: id,
        habits,
        tasks,
        taskCounts: goalTaskCounts(tasks),
        truncated: habitRows.length > GOAL_LINKS_MAX || taskRows.length > GOAL_LINKS_MAX,
      };
    });
  }
}
