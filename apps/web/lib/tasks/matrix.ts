import { TASK_QUADRANTS, type Task, type TaskQuadrant } from '@habit/shared-types';
import { suggestsUrgent, taskQuadrantFlags } from '@habit/shared-validation';

/**
 * Pure helpers of the Eisenhower matrix view (backlog P4-08, ADR-0046): the five places a card can
 * sit (four quadrants and the unclassified tray), how the keyboard moves a picked-up card between
 * them (mirrored in RTL), and which tasks the matrix shows.
 *
 * Layout (reading order; a CSS grid, so fa flows right to left):
 *
 * |               | Urgent     | Not urgent |
 * | ------------- | ---------- | ---------- |
 * | Important     | do_first   | schedule   |
 * | Not important | delegate   | eliminate  |
 *
 * and the unclassified tray below the grid.
 */
export const MATRIX_TRAY = 'unclassified' as const;
export type MatrixZone = TaskQuadrant | typeof MATRIX_TRAY;
export const MATRIX_ZONES: readonly MatrixZone[] = [...TASK_QUADRANTS, MATRIX_TRAY];

/** Grid cell of each zone: row 0..2 (2 = tray), column 0..1 (the tray spans both). */
const CELL: Record<MatrixZone, { row: number; col: number }> = {
  do_first: { row: 0, col: 0 },
  schedule: { row: 0, col: 1 },
  delegate: { row: 1, col: 0 },
  eliminate: { row: 1, col: 1 },
  unclassified: { row: 2, col: 0 },
};
const AT: Record<string, MatrixZone> = {
  '0/0': 'do_first',
  '0/1': 'schedule',
  '1/0': 'delegate',
  '1/1': 'eliminate',
};

export function zoneOf(task: Pick<Task, 'quadrant'>): MatrixZone {
  return task.quadrant ?? MATRIX_TRAY;
}

/** The flags a drop on `zone` sends (the tray clears both). */
export function zoneFlags(zone: MatrixZone): { urgent: boolean | null; important: boolean | null } {
  return taskQuadrantFlags(zone === MATRIX_TRAY ? null : zone);
}

/**
 * The zone a picked-up card moves to for a key, or `null` when the key does not move it (or the
 * card is at the edge). Arrows follow what the user sees: in RTL the "Not urgent" column is on the
 * left, so ArrowLeft moves to it and ArrowRight back. Down from the bottom row reaches the tray, Up
 * from the tray returns to the bottom row (the urgent side). Home = Do first, End = the tray.
 */
export function matrixStep(
  current: MatrixZone,
  key: string,
  dir: 'ltr' | 'rtl',
): MatrixZone | null {
  const { row, col } = CELL[current];
  const towardEnd = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
  const towardStart = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
  let next: MatrixZone | null = null;
  if (key === 'Home') next = 'do_first';
  else if (key === 'End') next = MATRIX_TRAY;
  else if (key === towardEnd && row < 2) next = AT[`${row}/${col + 1}`] ?? null;
  else if (key === towardStart && row < 2) next = AT[`${row}/${col - 1}`] ?? null;
  else if (key === 'ArrowDown') next = row === 1 ? MATRIX_TRAY : (AT[`${row + 1}/${col}`] ?? null);
  else if (key === 'ArrowUp') next = row === 2 ? 'delegate' : (AT[`${row - 1}/${col}`] ?? null);
  return next === current ? null : next;
}

/** Open tasks (to do, in progress) by zone, in the list's order. Closed tasks are left out. */
export function groupByZone(tasks: readonly Task[]): Record<MatrixZone, Task[]> {
  const groups: Record<MatrixZone, Task[]> = {
    do_first: [],
    schedule: [],
    delegate: [],
    eliminate: [],
    unclassified: [],
  };
  for (const task of tasks) {
    if (task.status === 'todo' || task.status === 'in_progress') groups[zoneOf(task)].push(task);
  }
  return groups;
}

/** How many tasks the matrix leaves out because they are completed or cancelled. */
export function closedCount(tasks: readonly Task[]): number {
  return tasks.filter((task) => task.status === 'completed' || task.status === 'cancelled').length;
}

/**
 * Whether to show the "due soon — urgent?" hint on a task: open, not already marked urgent, and
 * due within the hint window (overdue included). Shown only; never applied (ADR-0046).
 */
export function showsUrgencyHint(
  task: Pick<Task, 'urgent' | 'dueDate' | 'status'>,
  today: string,
): boolean {
  return (
    task.urgent !== true &&
    (task.status === 'todo' || task.status === 'in_progress') &&
    suggestsUrgent(task.dueDate, today)
  );
}
