/**
 * Smart schedule suggestions (backlog P4-10, ADR-0048). Pure: no I/O, no clock, no randomness —
 * the same input always answers the same proposal. A **deterministic heuristic**, not an AI: it
 * ranks a day's open tasks by deadline, Eisenhower flags and priority, and places them first-fit
 * into the free time of the day's available window. Nothing here writes anything; the API answers
 * the proposal and the user confirms (and may edit) it before any block is created.
 *
 * Guarantees (checked by `suggestions.property.test.ts` against {@link analyzePlanner}): adding
 * the proposed blocks to the existing ones never adds an `overlap`, `buffer_overlap`,
 * `outside_availability` or `over_capacity` conflict, never starts before `nowMinute` on today,
 * never exceeds the per-day block cap, and every start and end is on the 15-minute grid.
 *
 * Ranking (first wins; ADR-0048 §2):
 *   1. tier — overdue, due today, "do first" (urgent + important), due within 3 days,
 *      important (not urgent), everything else;
 *   2. priority — critical, high, medium, low;
 *   3. in progress before to do;
 *   4. earlier due date (no due date last);
 *   5. task id (stable tie-break).
 */
import type { TaskPriority, TaskStatus } from '@habit/shared-types';
import { addDays, isLocalDate, isoWeekday } from './dates.js';
import {
  MINUTES_PER_DAY,
  plannedMinutesOf,
  PlannerInputError,
  reservedRange,
  type PlannerAvailability,
  type PlannerTimes,
  type PlannerWindow,
} from './planner.js';

export const SUGGESTION_LIMITS = {
  /** Grid of every proposed start and end. */
  stepMinutes: 15,
  /** Duration of a task without an estimate. */
  defaultDurationMinutes: 30,
  /** Shortest proposed block. */
  minDurationMinutes: 15,
  /** Clamp of the history factor (actual ÷ estimate of recent completed tasks). */
  historyFactorMin: 0.5,
  historyFactorMax: 2,
  /** Completed tasks with both times needed before history adjusts estimates. */
  historyMinSamples: 3,
  /** "Due soon" horizon in days after the date. */
  dueSoonDays: 3,
  /** Blocks per date (ADR-0045). */
  maxBlocksPerDay: 50,
  /** Default buffers of a proposed block. */
  defaultBufferBeforeMinutes: 0,
  defaultBufferAfterMinutes: 5,
} as const;

export const SUGGESTION_REASONS = [
  'overdue',
  'due_today',
  'do_first',
  'due_soon',
  'important',
  'high_priority',
  'in_progress',
] as const;
export type SuggestionReason = (typeof SUGGESTION_REASONS)[number];

export const SUGGESTION_UNFIT_REASONS = [
  /** The day has no available window. */
  'day_unavailable',
  /** The date is before today, or today's window is already over. */
  'day_past',
  /** The day already holds the maximum number of blocks. */
  'block_limit',
  /** Longer (with buffers) than the whole available window. */
  'too_long',
  /** No free gap left that is long enough, or not enough capacity left. */
  'no_room',
] as const;
export type SuggestionUnfitReason = (typeof SUGGESTION_UNFIT_REASONS)[number];

export type SuggestionDurationSource = 'estimate' | 'estimate_adjusted' | 'default';

export interface SuggestionTaskInput {
  id: string;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  dueDate: string | null;
  urgent: boolean | null;
  important: boolean | null;
  estimatedMinutes: number | null;
}

export interface SuggestionExistingBlock extends PlannerTimes {
  id: string;
  /** Linked task, if any (tasks already planned on the date are not proposed again). */
  taskId?: string | null;
}

export interface SuggestionInput {
  date: string;
  /** The user's today (profile time zone). */
  today: string;
  /** Minutes since local midnight now (profile time zone); only used when `date === today`. */
  nowMinute: number;
  availability: PlannerAvailability;
  /** The date's existing blocks — kept exactly as they are. */
  blocks: readonly SuggestionExistingBlock[];
  tasks: readonly SuggestionTaskInput[];
  /** Actual ÷ estimate from history (see {@link historyFactor}); `null` = no adjustment. */
  historyFactor?: number | null;
  bufferBeforeMinutes?: number;
  bufferAfterMinutes?: number;
}

export interface SuggestedBlock {
  taskId: string;
  title: string;
  date: string;
  startMinute: number;
  endMinute: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  durationMinutes: number;
  durationSource: SuggestionDurationSource;
  /** Why the task ranks where it does, most important first (may be empty). */
  reasons: SuggestionReason[];
}

export interface UnfitTask {
  taskId: string;
  title: string;
  durationMinutes: number;
  reason: SuggestionUnfitReason;
  reasons: SuggestionReason[];
}

export interface SuggestionResult {
  date: string;
  window: PlannerWindow | null;
  /** The earliest minute a proposal may reserve (window start, or now rounded up on today). */
  earliestStartMinute: number | null;
  historyFactor: number | null;
  /** Proposed blocks, in start order. */
  blocks: SuggestedBlock[];
  /** Ranked tasks that did not fit, in rank order. */
  unfit: UnfitTask[];
  totals: {
    availableMinutes: number;
    /** Existing blocks' durations plus buffers. */
    existingPlannedMinutes: number;
    /** Proposed blocks' durations plus buffers. */
    suggestedMinutes: number;
    /** `available − existing − suggested`, never below 0. */
    freeMinutesAfter: number;
    /** Open tasks considered (after skipping those already planned on the date). */
    consideredTasks: number;
    /** Open tasks skipped because they already have a block on the date. */
    alreadyPlannedTasks: number;
  };
}

const PRIORITY_RANK: Record<TaskPriority, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/**
 * The history factor: total actual ÷ total estimated minutes of the given completed tasks, clamped
 * to 0.5..2 and rounded to two decimals; `null` with fewer than 3 usable samples (both positive).
 */
export function historyFactor(
  samples: readonly { estimatedMinutes: number | null; actualMinutes: number | null }[],
): number | null {
  let estimated = 0;
  let actual = 0;
  let count = 0;
  for (const s of samples) {
    if (s.estimatedMinutes === null || s.actualMinutes === null) continue;
    if (s.estimatedMinutes <= 0 || s.actualMinutes <= 0) continue;
    estimated += s.estimatedMinutes;
    actual += s.actualMinutes;
    count += 1;
  }
  if (count < SUGGESTION_LIMITS.historyMinSamples) return null;
  return clampFactor(actual / estimated);
}

function clampFactor(value: number): number {
  const clamped = Math.min(
    SUGGESTION_LIMITS.historyFactorMax,
    Math.max(SUGGESTION_LIMITS.historyFactorMin, value),
  );
  return Math.round(clamped * 100) / 100;
}

const ceilTo = (value: number, step: number) => Math.ceil(value / step) * step;

/** The proposed duration of a task (15-minute multiple, at least 15) and where it came from. */
export function suggestionDuration(
  estimatedMinutes: number | null,
  factor: number | null,
): { minutes: number; source: SuggestionDurationSource } {
  const step = SUGGESTION_LIMITS.stepMinutes;
  if (estimatedMinutes === null || estimatedMinutes <= 0) {
    return { minutes: SUGGESTION_LIMITS.defaultDurationMinutes, source: 'default' };
  }
  const adjusted = factor !== null && factor !== 1;
  const raw = adjusted ? estimatedMinutes * factor : estimatedMinutes;
  const minutes = Math.max(SUGGESTION_LIMITS.minDurationMinutes, ceilTo(Math.round(raw), step));
  return { minutes, source: adjusted ? 'estimate_adjusted' : 'estimate' };
}

/** Why a task matters on `date`, most important first. */
export function suggestionReasons(task: SuggestionTaskInput, date: string): SuggestionReason[] {
  const reasons: SuggestionReason[] = [];
  if (task.dueDate !== null) {
    if (task.dueDate < date) reasons.push('overdue');
    else if (task.dueDate === date) reasons.push('due_today');
  }
  if (task.urgent === true && task.important === true) reasons.push('do_first');
  if (
    task.dueDate !== null &&
    task.dueDate > date &&
    task.dueDate <= addDays(date, SUGGESTION_LIMITS.dueSoonDays)
  ) {
    reasons.push('due_soon');
  }
  if (task.important === true && task.urgent !== true) reasons.push('important');
  if (task.priority === 'critical' || task.priority === 'high') reasons.push('high_priority');
  if (task.status === 'in_progress') reasons.push('in_progress');
  return reasons;
}

function tierOf(reasons: readonly SuggestionReason[]): number {
  const order: SuggestionReason[] = ['overdue', 'due_today', 'do_first', 'due_soon', 'important'];
  for (let i = 0; i < order.length; i += 1) if (reasons.includes(order[i]!)) return i;
  return order.length;
}

/** Ranks tasks for `date` (see the module comment); does not filter. */
export function rankSuggestionTasks<T extends SuggestionTaskInput>(
  tasks: readonly T[],
  date: string,
): { task: T; reasons: SuggestionReason[] }[] {
  const ranked = tasks.map((task) => ({ task, reasons: suggestionReasons(task, date) }));
  ranked.sort((a, b) => {
    const tier = tierOf(a.reasons) - tierOf(b.reasons);
    if (tier !== 0) return tier;
    const priority = PRIORITY_RANK[a.task.priority] - PRIORITY_RANK[b.task.priority];
    if (priority !== 0) return priority;
    const progress =
      (a.task.status === 'in_progress' ? 0 : 1) - (b.task.status === 'in_progress' ? 0 : 1);
    if (progress !== 0) return progress;
    const ad = a.task.dueDate ?? '9999-12-31';
    const bd = b.task.dueDate ?? '9999-12-31';
    if (ad !== bd) return ad < bd ? -1 : 1;
    return a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0;
  });
  return ranked;
}

function windowOf(availability: PlannerAvailability, date: string): PlannerWindow | null {
  const window = availability[isoWeekday(date)];
  if (!window || window.endMinute <= window.startMinute) return null;
  return window;
}

function assertBuffer(value: number, what: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 240) {
    throw new PlannerInputError(`${what} must be a whole number of minutes in 0..240`);
  }
}

interface Range {
  start: number;
  end: number;
}

/**
 * Proposes blocks for the open tasks of `date` (see the module comment). Existing blocks are
 * fixed; only free gaps inside the window (after now, on today) are filled.
 */
export function suggestDaySchedule(input: SuggestionInput): SuggestionResult {
  if (!isLocalDate(input.date) || !isLocalDate(input.today)) {
    throw new PlannerInputError('date and today must be local dates');
  }
  if (!Number.isInteger(input.nowMinute) || input.nowMinute < 0 || input.nowMinute > 1440) {
    throw new PlannerInputError('nowMinute must be a whole minute in 0..1440');
  }
  const step = SUGGESTION_LIMITS.stepMinutes;
  const before = input.bufferBeforeMinutes ?? SUGGESTION_LIMITS.defaultBufferBeforeMinutes;
  const after = input.bufferAfterMinutes ?? SUGGESTION_LIMITS.defaultBufferAfterMinutes;
  assertBuffer(before, 'bufferBeforeMinutes');
  assertBuffer(after, 'bufferAfterMinutes');
  const factor =
    input.historyFactor === null ||
    input.historyFactor === undefined ||
    !Number.isFinite(input.historyFactor) ||
    input.historyFactor <= 0
      ? null
      : clampFactor(input.historyFactor);

  const window = windowOf(input.availability, input.date);
  const availableMinutes = window ? window.endMinute - window.startMinute : 0;
  const existingPlannedMinutes = input.blocks.reduce((sum, b) => sum + plannedMinutesOf(b), 0);

  const plannedTaskIds = new Set(
    input.blocks.map((b) => b.taskId).filter((id): id is string => typeof id === 'string'),
  );
  const open = input.tasks.filter((t) => t.status === 'todo' || t.status === 'in_progress');
  const candidates = open.filter((t) => !plannedTaskIds.has(t.id));
  const ranked = rankSuggestionTasks(candidates, input.date);

  // Where proposals may go: inside the window, never before now on today.
  let earliest: number | null = null;
  let dayReason: SuggestionUnfitReason | null = null;
  if (!window) {
    dayReason = 'day_unavailable';
  } else if (input.date < input.today) {
    dayReason = 'day_past';
  } else {
    earliest = window.startMinute;
    if (input.date === input.today) earliest = Math.max(earliest, ceilTo(input.nowMinute, step));
    if (earliest >= window.endMinute) {
      dayReason = 'day_past';
      earliest = null;
    }
  }
  if (!dayReason && input.blocks.length >= SUGGESTION_LIMITS.maxBlocksPerDay) {
    dayReason = 'block_limit';
  }

  const reserved: Range[] = input.blocks.map((b) => reservedRange(b));
  let capacityLeft = availableMinutes - existingPlannedMinutes;
  let slotsLeft = SUGGESTION_LIMITS.maxBlocksPerDay - input.blocks.length;
  const proposed: SuggestedBlock[] = [];
  const unfit: UnfitTask[] = [];

  for (const { task, reasons } of ranked) {
    const duration = suggestionDuration(task.estimatedMinutes, factor);
    const planned = duration.minutes + before + after;
    const miss = (reason: SuggestionUnfitReason) =>
      unfit.push({
        taskId: task.id,
        title: task.title,
        durationMinutes: duration.minutes,
        reason,
        reasons,
      });
    if (dayReason) {
      miss(dayReason);
      continue;
    }
    if (slotsLeft <= 0) {
      miss('block_limit');
      continue;
    }
    if (planned > availableMinutes) {
      miss('too_long');
      continue;
    }
    if (planned > capacityLeft) {
      miss('no_room');
      continue;
    }
    const start = firstFit(reserved, duration.minutes, before, after, earliest!, window!.endMinute);
    if (start === null) {
      miss('no_room');
      continue;
    }
    const block: SuggestedBlock = {
      taskId: task.id,
      title: task.title,
      date: input.date,
      startMinute: start,
      endMinute: start + duration.minutes,
      bufferBeforeMinutes: before,
      bufferAfterMinutes: after,
      durationMinutes: duration.minutes,
      durationSource: duration.source,
      reasons,
    };
    proposed.push(block);
    reserved.push(reservedRange(block));
    capacityLeft -= planned;
    slotsLeft -= 1;
  }

  proposed.sort((a, b) => a.startMinute - b.startMinute);
  const suggestedMinutes = proposed.reduce((sum, b) => sum + plannedMinutesOf(b), 0);
  return {
    date: input.date,
    window,
    earliestStartMinute: earliest,
    historyFactor: factor,
    blocks: proposed,
    unfit,
    totals: {
      availableMinutes,
      existingPlannedMinutes,
      suggestedMinutes,
      freeMinutesAfter: Math.max(0, availableMinutes - existingPlannedMinutes - suggestedMinutes),
      consideredTasks: candidates.length,
      alreadyPlannedTasks: open.length - candidates.length,
    },
  };
}

/**
 * The first start on the grid where `[start − before, start + length + after)` lies inside
 * `[from, to)` and intersects no reserved range; `null` when nothing fits.
 */
function firstFit(
  reserved: readonly Range[],
  length: number,
  before: number,
  after: number,
  from: number,
  to: number,
): number | null {
  const step = SUGGESTION_LIMITS.stepMinutes;
  for (let start = ceilTo(from + before, step); start + length + after <= to; start += step) {
    const lo = start - before;
    const hi = Math.min(MINUTES_PER_DAY, start + length + after);
    if (reserved.every((r) => !(lo < r.end && r.start < hi))) return start;
  }
  return null;
}

export interface SuggestionApplyBlock extends PlannerTimes {
  taskId: string;
}

export type SuggestionApplyProblem =
  | { kind: 'grid'; index: number }
  | { kind: 'past'; index: number }
  | { kind: 'outside_availability'; index: number }
  | { kind: 'overlap'; index: number }
  | { kind: 'duplicate_task'; index: number }
  | { kind: 'over_capacity' }
  | { kind: 'block_limit' };

/**
 * Re-checks a confirmed (possibly edited) proposal against the date's **current** blocks — the
 * same rules {@link suggestDaySchedule} follows: 15-minute grid, inside the window, not before now
 * on today, no overlap with any block's or other proposal's reserved time, capacity and block cap.
 * Answers every problem found (empty = safe to apply).
 */
export function checkSuggestionApply(input: {
  date: string;
  today: string;
  nowMinute: number;
  availability: PlannerAvailability;
  blocks: readonly SuggestionExistingBlock[];
  proposals: readonly SuggestionApplyBlock[];
}): SuggestionApplyProblem[] {
  const step = SUGGESTION_LIMITS.stepMinutes;
  const window = windowOf(input.availability, input.date);
  const problems: SuggestionApplyProblem[] = [];
  const earliest =
    input.date < input.today
      ? MINUTES_PER_DAY + 1
      : input.date === input.today
        ? ceilTo(input.nowMinute, step)
        : 0;
  const reserved: Range[] = input.blocks.map((b) => reservedRange(b));
  const seen = new Set<string>();
  let planned = input.blocks.reduce((sum, b) => sum + plannedMinutesOf(b), 0);
  input.proposals.forEach((p, index) => {
    if (p.startMinute % step !== 0 || p.endMinute % step !== 0 || p.endMinute <= p.startMinute) {
      problems.push({ kind: 'grid', index });
    }
    const range = reservedRange(p);
    if (range.start < earliest) problems.push({ kind: 'past', index });
    if (!window || range.start < window.startMinute || range.end > window.endMinute) {
      problems.push({ kind: 'outside_availability', index });
    }
    if (reserved.some((r) => range.start < r.end && r.start < range.end)) {
      problems.push({ kind: 'overlap', index });
    }
    if (seen.has(p.taskId)) problems.push({ kind: 'duplicate_task', index });
    seen.add(p.taskId);
    reserved.push(range);
    planned += plannedMinutesOf(p);
  });
  const available = window ? window.endMinute - window.startMinute : 0;
  if (input.proposals.length > 0 && planned > available) problems.push({ kind: 'over_capacity' });
  if (input.blocks.length + input.proposals.length > SUGGESTION_LIMITS.maxBlocksPerDay) {
    problems.push({ kind: 'block_limit' });
  }
  return problems;
}
