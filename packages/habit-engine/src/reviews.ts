/**
 * Daily and weekly review metrics (backlog P4-09, ADR-0047). Pure: no I/O, no clock. Compares the
 * planned blocks of a period (`planner_blocks`, ADR-0045) with what actually got done (`tasks`,
 * ADR-0040). Every number a review shows comes from here, never from an LLM (PRD §AI).
 *
 * Definitions (ADR-0047 §2):
 * - The **period** is one local date (`daily`) or the 7 dates of the week containing the anchor
 *   date, starting on the user's week start (`weekly`). Dates are local to the profile time zone.
 * - A task's **completion date** (`completedOn`) is the local date, in the profile time zone, of
 *   its `completedAt` instant; the caller converts it (`localDateAt`). A task that is not
 *   `completed` has none.
 * - **Planned minutes** are block durations (`end − start`), buffers excluded, split by kind.
 * - A **planned task** is a distinct task linked by at least one block of the period. It counts as
 *   **done** when it is `completed` with a completion date on or before the period's last date
 *   (finishing it early still meets the plan); otherwise **not done** (still open, cancelled, or
 *   completed after the period). Completion rate = done ÷ planned, as a whole percent rounded
 *   down; `null` when nothing was planned.
 * - An **unplanned completion** is a task completed within the period that no block of the period
 *   links.
 * - **Estimate vs actual** covers tasks completed within the period that carry both an estimate
 *   and an actual time.
 * - **Overdue** tasks are open (todo / in progress) with a due date before the review's
 *   reference date: the day after the period, or `today` when that is earlier.
 * - **Conflicts** are those `analyzePlanner` flags for the period's dates.
 */
import type { WeekStart } from '@habit/localization';
import { addDays, formatLocalDate, isLocalDate, parseLocalDate } from './dates.js';
import { assertWeekStart, weekOf } from './periods.js';
import {
  analyzePlanner,
  PLANNER_CONFLICT_KINDS,
  PlannerInputError,
  type PlannerAvailability,
  type PlannerConflictKind,
} from './planner.js';

export const REVIEW_KINDS = ['daily', 'weekly'] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

export const REVIEW_BLOCK_KINDS = ['task', 'focus', 'break', 'event'] as const;
export type ReviewBlockKind = (typeof REVIEW_BLOCK_KINDS)[number];

export type ReviewTaskStatus = 'todo' | 'in_progress' | 'completed' | 'cancelled';

export interface ReviewPeriod {
  kind: ReviewKind;
  startDate: string;
  endDate: string;
  /** Every date of the period, in order (1 or 7). */
  dates: string[];
}

export interface ReviewBlockInput {
  id: string;
  date: string;
  startMinute: number;
  endMinute: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  kind: ReviewBlockKind;
  taskId: string | null;
}

export interface ReviewTaskInput {
  id: string;
  status: ReviewTaskStatus;
  /** Local date (profile time zone) of `completedAt`; `null` unless completed. */
  completedOn: string | null;
  dueDate: string | null;
  estimatedMinutes: number | null;
  actualMinutes: number | null;
}

export interface ReviewDayMetrics {
  date: string;
  plannedMinutes: number;
  blockCount: number;
  completedTasks: number;
}

export interface ReviewMetrics {
  period: { kind: ReviewKind; startDate: string; endDate: string };
  /** The date overdue tasks are judged against. */
  referenceDate: string;
  planned: {
    totalMinutes: number;
    byKind: Record<ReviewBlockKind, number>;
    blockCount: number;
    /** Available minutes of the period's days (the planner's available hours). */
    availableMinutes: number;
  };
  plannedTasks: {
    planned: number;
    done: number;
    notDone: number;
    /** Whole percent rounded down; `null` when no task was planned. */
    completionRate: number | null;
    /** Block minutes of tasks done / not done. */
    doneMinutes: number;
    notDoneMinutes: number;
  };
  completed: {
    /** Tasks completed within the period. */
    total: number;
    planned: number;
    unplanned: number;
  };
  estimates: {
    /** Tasks completed within the period with both an estimate and an actual time. */
    count: number;
    estimatedMinutes: number;
    actualMinutes: number;
    /** `actual − estimated` (positive = took longer). */
    differenceMinutes: number;
  };
  overdueOpen: number;
  conflicts: { total: number; byKind: Record<PlannerConflictKind, number> };
  days: ReviewDayMetrics[];
}

export class ReviewInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewInputError';
  }
}

/** The review period of `kind` containing `date` (weeks start on `weekStart`). */
export function reviewPeriod(kind: ReviewKind, date: string, weekStart: WeekStart): ReviewPeriod {
  if (!isLocalDate(date)) throw new ReviewInputError('date must be a local date');
  if (kind === 'daily') return { kind, startDate: date, endDate: date, dates: [date] };
  if (kind !== 'weekly') throw new ReviewInputError('kind must be daily or weekly');
  assertWeekStart(weekStart);
  const range = weekOf(parseLocalDate(date), weekStart);
  const startDate = formatLocalDate(range.start);
  const dates = Array.from({ length: 7 }, (_, i) => addDays(startDate, i));
  return { kind, startDate, endDate: dates[6]!, dates };
}

const isOpen = (status: ReviewTaskStatus) => status === 'todo' || status === 'in_progress';

const zeroKinds = (): Record<ReviewBlockKind, number> => ({
  task: 0,
  focus: 0,
  break: 0,
  event: 0,
});

/**
 * Planned-versus-actual metrics of a period. `blocks` outside the period are ignored; `tasks`
 * should hold every task a block of the period links plus every task completed in the period and
 * every open task with a due date (others do not change the answer). Duplicate task ids are
 * refused. Deterministic: the same input always answers the same output.
 */
export function reviewMetrics(input: {
  period: ReviewPeriod;
  today: string;
  blocks: readonly ReviewBlockInput[];
  tasks: readonly ReviewTaskInput[];
  availability: PlannerAvailability;
}): ReviewMetrics {
  const { period, today } = input;
  if (!isLocalDate(today)) throw new ReviewInputError('today must be a local date');
  if (period.dates.length === 0 || period.dates.some((d) => !isLocalDate(d))) {
    throw new ReviewInputError('period dates must be local dates');
  }
  const inPeriod = (date: string | null): date is string =>
    date !== null && date >= period.startDate && date <= period.endDate;

  const tasks = new Map<string, ReviewTaskInput>();
  for (const task of input.tasks) {
    if (tasks.has(task.id)) throw new ReviewInputError(`duplicate task ${task.id}`);
    if (task.completedOn !== null && !isLocalDate(task.completedOn)) {
      throw new ReviewInputError('completedOn must be a local date');
    }
    tasks.set(task.id, task);
  }
  const completedOn = (task: ReviewTaskInput) =>
    task.status === 'completed' ? task.completedOn : null;

  const blocks = input.blocks.filter((b) => inPeriod(b.date));
  const byKind = zeroKinds();
  const minutesByTask = new Map<string, number>();
  const days = new Map<string, ReviewDayMetrics>(
    period.dates.map((date) => [
      date,
      { date, plannedMinutes: 0, blockCount: 0, completedTasks: 0 },
    ]),
  );
  let totalMinutes = 0;
  for (const block of blocks) {
    if (!REVIEW_BLOCK_KINDS.includes(block.kind)) {
      throw new ReviewInputError(`unknown block kind ${String(block.kind)}`);
    }
    const minutes = block.endMinute - block.startMinute;
    totalMinutes += minutes;
    byKind[block.kind] += minutes;
    const day = days.get(block.date);
    if (day) {
      day.plannedMinutes += minutes;
      day.blockCount += 1;
    }
    if (block.taskId !== null) {
      minutesByTask.set(block.taskId, (minutesByTask.get(block.taskId) ?? 0) + minutes);
    }
  }

  let done = 0;
  let doneMinutes = 0;
  let notDoneMinutes = 0;
  for (const [taskId, minutes] of minutesByTask) {
    const task = tasks.get(taskId);
    const on = task ? completedOn(task) : null;
    if (on !== null && on <= period.endDate) {
      done += 1;
      doneMinutes += minutes;
    } else {
      notDoneMinutes += minutes;
    }
  }
  const planned = minutesByTask.size;

  let completedTotal = 0;
  let completedPlanned = 0;
  const estimates = { count: 0, estimatedMinutes: 0, actualMinutes: 0, differenceMinutes: 0 };
  const referenceDate = addDays(period.endDate, 1) < today ? addDays(period.endDate, 1) : today;
  let overdueOpen = 0;
  for (const task of tasks.values()) {
    const on = completedOn(task);
    if (inPeriod(on)) {
      completedTotal += 1;
      if (minutesByTask.has(task.id)) completedPlanned += 1;
      const day = days.get(on);
      if (day) day.completedTasks += 1;
      if (task.estimatedMinutes !== null && task.actualMinutes !== null) {
        estimates.count += 1;
        estimates.estimatedMinutes += task.estimatedMinutes;
        estimates.actualMinutes += task.actualMinutes;
      }
    }
    if (isOpen(task.status) && task.dueDate !== null && task.dueDate < referenceDate) {
      overdueOpen += 1;
    }
  }
  estimates.differenceMinutes = estimates.actualMinutes - estimates.estimatedMinutes;

  let analysis;
  try {
    analysis = analyzePlanner({
      dates: period.dates,
      availability: input.availability,
      blocks: blocks.map((b) => {
        const task = b.taskId !== null ? tasks.get(b.taskId) : undefined;
        return {
          id: b.id,
          date: b.date,
          startMinute: b.startMinute,
          endMinute: b.endMinute,
          bufferBeforeMinutes: b.bufferBeforeMinutes,
          bufferAfterMinutes: b.bufferAfterMinutes,
          task: task ? { dueDate: task.dueDate, open: isOpen(task.status) } : null,
        };
      }),
    });
  } catch (error) {
    if (error instanceof PlannerInputError) throw new ReviewInputError(error.message);
    throw error;
  }
  const conflictsByKind = Object.fromEntries(PLANNER_CONFLICT_KINDS.map((k) => [k, 0])) as Record<
    PlannerConflictKind,
    number
  >;
  for (const conflict of analysis.conflicts) conflictsByKind[conflict.kind] += 1;

  return {
    period: { kind: period.kind, startDate: period.startDate, endDate: period.endDate },
    referenceDate,
    planned: {
      totalMinutes,
      byKind,
      blockCount: blocks.length,
      availableMinutes: analysis.days.reduce((sum, d) => sum + d.availableMinutes, 0),
    },
    plannedTasks: {
      planned,
      done,
      notDone: planned - done,
      completionRate: planned === 0 ? null : Math.floor((done * 100) / planned),
      doneMinutes,
      notDoneMinutes,
    },
    completed: {
      total: completedTotal,
      planned: completedPlanned,
      unplanned: completedTotal - completedPlanned,
    },
    estimates,
    overdueOpen,
    conflicts: { total: analysis.conflicts.length, byKind: conflictsByKind },
    days: period.dates.map((date) => days.get(date)!),
  };
}
