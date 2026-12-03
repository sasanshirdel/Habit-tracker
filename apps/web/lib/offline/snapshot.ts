import type { HabitWeek, Task, TaskList, TaskStatus } from '@habit/shared-types';
import { applyOptimistic } from '@/lib/habits/optimistic';
import type { OfflineOp } from './store';

/**
 * The snapshot read model (backlog P8-02, ADR-0068 §3): the little the today screens need when
 * the API cannot be reached — this week's habits with their check-ins, and the open tasks — and
 * nothing more. Free text that is not needed to tick something off (habit descriptions, task
 * notes) is dropped before it reaches the device. Journal, mood, captures' inbox and AI
 * conversations are never snapshotted.
 */

/** The current week only (it contains today); any other week is not kept. */
export function habitWeekSnapshot(week: HabitWeek): HabitWeek | null {
  if (week.today < week.from || week.today > week.to) return null;
  return {
    ...week,
    habits: week.habits.map((row) => ({ ...row, habit: { ...row.habit, description: null } })),
  };
}

const OPEN: ReadonlySet<TaskStatus> = new Set<TaskStatus>(['todo', 'in_progress']);

/** Open (to do / in progress) top-level tasks, without notes. */
export function openTasksSnapshot(list: TaskList): TaskList {
  return {
    truncated: list.truncated,
    data: list.data
      .filter((task) => OPEN.has(task.status))
      .map((task): Task => ({ ...task, notes: null })),
  };
}

/** The snapshot week with the writes still waiting in the queue applied (what the user did). */
export function withPendingCheckIns(week: HabitWeek, ops: readonly OfflineOp[]): HabitWeek {
  let next = week;
  for (const op of ops) {
    if (op.type !== 'habit.checkIn' || op.status !== 'pending') continue;
    next = applyOptimistic(next, op.payload);
  }
  return next;
}

/** The snapshot tasks with the queued status changes applied. */
export function withPendingTaskStatus(list: TaskList, ops: readonly OfflineOp[]): TaskList {
  const status = new Map<string, TaskStatus>();
  for (const op of ops) {
    if (op.type === 'task.setStatus' && op.status === 'pending') {
      status.set(op.payload.taskId, op.payload.status as TaskStatus);
    }
  }
  if (status.size === 0) return list;
  return {
    ...list,
    data: list.data.map((task) =>
      status.has(task.id) ? { ...task, status: status.get(task.id)! } : task,
    ),
  };
}
