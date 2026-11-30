import { TASK_STATUSES, type Task, type TaskStatus } from '@habit/shared-types';

/**
 * Pure helpers of the task views (backlog P4-06, ADR-0043): which view the URL asks for, how the
 * keyboard moves a picked-up card between kanban columns (mirrored in RTL), and the calendar view's
 * agenda grouping by due date.
 */

/** The three views PRD §3.3 names, plus the Eisenhower matrix (P4-08), in the switcher's order. */
export const TASK_VIEWS = ['list', 'calendar', 'board', 'matrix'] as const;
export type TaskView = (typeof TASK_VIEWS)[number];

/** `?view=` → a view; anything else is the list. */
export function parseTaskView(value: string | null | undefined): TaskView {
  return (TASK_VIEWS as readonly string[]).includes(value ?? '') ? (value as TaskView) : 'list';
}

/** Kanban columns, in reading order (CSS grid flows them right to left in RTL). */
export const BOARD_COLUMNS: readonly TaskStatus[] = TASK_STATUSES;

/**
 * The column a picked-up card moves to for an arrow key, or `null` when the key does not move it
 * (or it is already at the edge). Arrow keys follow what the user sees: in RTL the next column is
 * to the left, so ArrowLeft moves forward and ArrowRight back. Up/Down move forward/back too, for
 * users of a narrow screen where the columns are tabs.
 */
export function boardStep(current: TaskStatus, key: string, dir: 'ltr' | 'rtl'): TaskStatus | null {
  const forwardKey = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
  const backKey = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
  let delta = 0;
  if (key === forwardKey || key === 'ArrowDown') delta = 1;
  else if (key === backKey || key === 'ArrowUp') delta = -1;
  else if (key === 'Home') delta = -BOARD_COLUMNS.length;
  else if (key === 'End') delta = BOARD_COLUMNS.length;
  if (delta === 0) return null;
  const index = BOARD_COLUMNS.indexOf(current);
  const next = Math.min(BOARD_COLUMNS.length - 1, Math.max(0, index + delta));
  return next === index ? null : (BOARD_COLUMNS[next] ?? null);
}

/** Pointer travel (CSS px) before a press on a card's handle becomes a drag. */
export const DRAG_THRESHOLD = 6;

export function groupByStatus(tasks: readonly Task[]): Record<TaskStatus, Task[]> {
  const groups = { todo: [], in_progress: [], completed: [], cancelled: [] } as Record<
    TaskStatus,
    Task[]
  >;
  for (const task of tasks) groups[task.status].push(task);
  return groups;
}

export type AgendaGroup =
  | { kind: 'overdue'; tasks: Task[] }
  | { kind: 'day'; date: string; tasks: Task[] }
  | { kind: 'none'; tasks: Task[] };

/**
 * The calendar view's agenda: open tasks due before `today` first ("Overdue"), then one group per
 * due date in date order (today included), then tasks without a due date. Completed and cancelled
 * tasks are never overdue — they sit on their due date. Order inside a group is the list's order.
 */
export function agendaGroups(tasks: readonly Task[], today: string): AgendaGroup[] {
  const overdue: Task[] = [];
  const none: Task[] = [];
  const days = new Map<string, Task[]>();
  for (const task of tasks) {
    if (task.dueDate === null) none.push(task);
    else if (task.dueDate < today && (task.status === 'todo' || task.status === 'in_progress')) {
      overdue.push(task);
    } else {
      const list = days.get(task.dueDate) ?? [];
      list.push(task);
      days.set(task.dueDate, list);
    }
  }
  const groups: AgendaGroup[] = [];
  if (overdue.length > 0) groups.push({ kind: 'overdue', tasks: overdue });
  for (const date of [...days.keys()].sort()) {
    groups.push({ kind: 'day', date, tasks: days.get(date) ?? [] });
  }
  if (none.length > 0) groups.push({ kind: 'none', tasks: none });
  return groups;
}

/** Whether an open task is past its due date. */
export function isOverdue(task: Pick<Task, 'dueDate' | 'status'>, today: string): boolean {
  return (
    task.dueDate !== null &&
    task.dueDate < today &&
    (task.status === 'todo' || task.status === 'in_progress')
  );
}

/** Whole minutes as "1 h 30 min" parts: `{ hours, minutes }`. */
export function splitMinutes(total: number): { hours: number; minutes: number } {
  return { hours: Math.floor(total / 60), minutes: total % 60 };
}
