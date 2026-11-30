/**
 * Planner conflict detection (backlog P4-07, ADR-0045). Pure: no I/O, no clock. Works on local
 * dates (`YYYY-MM-DD`, the user's profile time zone) and minutes since local midnight, so DST and
 * zone changes cannot move a block (ADR-0029). Conflicts are **flagged, never refused**: the API
 * saves any well-formed block and answers the conflicts beside it.
 *
 * Definitions (ADR-0045 §4):
 * - A block occupies `[start, end)`; with its buffers it **reserves**
 *   `[start − bufferBefore, end + bufferAfter)` (clamped to the day).
 * - `overlap`: two blocks of the same day whose occupied times intersect.
 * - `buffer_overlap`: two blocks whose occupied times do not intersect but whose reserved times
 *   do (a buffer runs into another block or into its buffer).
 * - `outside_availability`: a block whose occupied time is not inside the day's available window
 *   (or the day has none).
 * - `over_capacity`: a day whose planned minutes (every block's duration plus its buffers) exceed
 *   its available minutes.
 * - `past_due`: a block of an open task scheduled after that task's due date.
 */
import { isLocalDate, isoWeekday } from './dates.js';

export const MINUTES_PER_DAY = 1440;

export const PLANNER_CONFLICT_KINDS = [
  'overlap',
  'buffer_overlap',
  'outside_availability',
  'over_capacity',
  'past_due',
] as const;
export type PlannerConflictKind = (typeof PLANNER_CONFLICT_KINDS)[number];

/** A day's available window in minutes since local midnight; `null` = not available that day. */
export interface PlannerWindow {
  startMinute: number;
  endMinute: number;
}

/** Availability per ISO weekday (1 = Monday … 7 = Sunday); a missing weekday = not available. */
export type PlannerAvailability = Readonly<Record<number, PlannerWindow | null | undefined>>;

export interface PlannerBlockInput {
  id: string;
  date: string;
  startMinute: number;
  endMinute: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  /** The linked task's due date and whether it is still open (todo / in progress). */
  task?: { dueDate: string | null; open: boolean } | null;
}

/** The times of a block (what buffers and free slots need). */
export type PlannerTimes = Pick<
  PlannerBlockInput,
  'startMinute' | 'endMinute' | 'bufferBeforeMinutes' | 'bufferAfterMinutes'
>;

export interface PlannerConflict {
  kind: PlannerConflictKind;
  date: string;
  /** The blocks involved, sorted (empty for `over_capacity`, which is about the day). */
  blockIds: string[];
}

export interface PlannerDaySummary {
  date: string;
  /** ISO weekday of the date. */
  weekday: number;
  window: PlannerWindow | null;
  availableMinutes: number;
  /** Durations plus buffers of the day's blocks. */
  plannedMinutes: number;
  /** `availableMinutes − plannedMinutes`, never below 0. */
  freeMinutes: number;
  overCapacity: boolean;
}

export interface PlannerAnalysis {
  days: PlannerDaySummary[];
  conflicts: PlannerConflict[];
}

export class PlannerInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlannerInputError';
  }
}

function assertMinute(value: number, what: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MINUTES_PER_DAY) {
    throw new PlannerInputError(`${what} must be a whole minute in 0..${MINUTES_PER_DAY}`);
  }
}

/** Throws {@link PlannerInputError} unless the block is well formed (`end > start`, same day). */
export function assertPlannerBlock(block: PlannerBlockInput): void {
  if (!isLocalDate(block.date)) throw new PlannerInputError('date must be a local date');
  assertMinute(block.startMinute, 'startMinute');
  assertMinute(block.endMinute, 'endMinute');
  if (block.endMinute <= block.startMinute) {
    throw new PlannerInputError('endMinute must be after startMinute');
  }
  for (const [value, what] of [
    [block.bufferBeforeMinutes, 'bufferBeforeMinutes'],
    [block.bufferAfterMinutes, 'bufferAfterMinutes'],
  ] as const) {
    if (!Number.isInteger(value) || value < 0 || value > MINUTES_PER_DAY) {
      throw new PlannerInputError(`${what} must be a whole number of minutes`);
    }
  }
}

/** The window a block reserves with its buffers, clamped to its day. */
export function reservedRange(block: PlannerTimes): { start: number; end: number } {
  return {
    start: Math.max(0, block.startMinute - block.bufferBeforeMinutes),
    end: Math.min(MINUTES_PER_DAY, block.endMinute + block.bufferAfterMinutes),
  };
}

/** Minutes a block plans: its duration plus both buffers (buffers count even past midnight). */
export function plannedMinutesOf(block: PlannerTimes): number {
  return block.endMinute - block.startMinute + block.bufferBeforeMinutes + block.bufferAfterMinutes;
}

const intersects = (a: { start: number; end: number }, b: { start: number; end: number }) =>
  a.start < b.end && b.start < a.end;

function windowOf(availability: PlannerAvailability, weekday: number): PlannerWindow | null {
  const window = availability[weekday];
  if (!window || window.endMinute <= window.startMinute) return null;
  return window;
}

/**
 * Day summaries for `dates` (in the order given) and every conflict among `blocks` (blocks on
 * dates outside `dates` still get their block conflicts; only listed dates get summaries and
 * `over_capacity`). Conflicts are sorted by date, then kind (in {@link PLANNER_CONFLICT_KINDS}
 * order), then block ids. Deterministic: the same input always answers the same output.
 */
export function analyzePlanner(input: {
  dates: readonly string[];
  blocks: readonly PlannerBlockInput[];
  availability: PlannerAvailability;
}): PlannerAnalysis {
  for (const date of input.dates) {
    if (!isLocalDate(date)) throw new PlannerInputError('dates must be local dates');
  }
  const byDate = new Map<string, PlannerBlockInput[]>();
  for (const block of input.blocks) {
    assertPlannerBlock(block);
    const list = byDate.get(block.date) ?? [];
    list.push(block);
    byDate.set(block.date, list);
  }

  const conflicts: PlannerConflict[] = [];
  for (const [date, blocks] of byDate) {
    const window = windowOf(input.availability, isoWeekday(date));
    const sorted = [...blocks].sort(
      (a, b) => a.startMinute - b.startMinute || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    for (let i = 0; i < sorted.length; i += 1) {
      const a = sorted[i]!;
      const aCore = { start: a.startMinute, end: a.endMinute };
      const aReserved = reservedRange(a);
      for (let j = i + 1; j < sorted.length; j += 1) {
        const b = sorted[j]!;
        const bCore = { start: b.startMinute, end: b.endMinute };
        const kind: PlannerConflictKind | null = intersects(aCore, bCore)
          ? 'overlap'
          : intersects(aReserved, reservedRange(b))
            ? 'buffer_overlap'
            : null;
        if (kind) conflicts.push({ kind, date, blockIds: [a.id, b.id].sort() });
      }
      if (!window || a.startMinute < window.startMinute || a.endMinute > window.endMinute) {
        conflicts.push({ kind: 'outside_availability', date, blockIds: [a.id] });
      }
      if (a.task?.open && a.task.dueDate !== null && date > a.task.dueDate) {
        conflicts.push({ kind: 'past_due', date, blockIds: [a.id] });
      }
    }
  }

  const days: PlannerDaySummary[] = input.dates.map((date) => {
    const weekday = isoWeekday(date);
    const window = windowOf(input.availability, weekday);
    const availableMinutes = window ? window.endMinute - window.startMinute : 0;
    const plannedMinutes = (byDate.get(date) ?? []).reduce(
      (sum, b) => sum + plannedMinutesOf(b),
      0,
    );
    const overCapacity = plannedMinutes > availableMinutes;
    if (overCapacity) conflicts.push({ kind: 'over_capacity', date, blockIds: [] });
    return {
      date,
      weekday,
      window,
      availableMinutes,
      plannedMinutes,
      freeMinutes: Math.max(0, availableMinutes - plannedMinutes),
      overCapacity,
    };
  });

  const kindOrder = (k: PlannerConflictKind) => PLANNER_CONFLICT_KINDS.indexOf(k);
  conflicts.sort(
    (a, b) =>
      (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) ||
      kindOrder(a.kind) - kindOrder(b.kind) ||
      a.blockIds.join(',').localeCompare(b.blockIds.join(',')),
  );
  return { days, conflicts };
}

/** Snaps minutes to the nearest multiple of `step` (15 in the planner UI), within the day. */
export function snapMinutes(minutes: number, step = 15): number {
  const snapped = Math.round(minutes / step) * step;
  return Math.min(MINUTES_PER_DAY, Math.max(0, snapped));
}

/**
 * Moves a block's `[start, end)` by `delta` minutes keeping its length, clamped inside the day
 * (a block never crosses midnight, ADR-0045).
 */
export function shiftWithinDay(
  range: { startMinute: number; endMinute: number },
  delta: number,
): { startMinute: number; endMinute: number } {
  const length = range.endMinute - range.startMinute;
  const start = Math.min(MINUTES_PER_DAY - length, Math.max(0, range.startMinute + delta));
  return { startMinute: start, endMinute: start + length };
}

/**
 * The first free start (on the `step` grid) of a `length`-minute block on a day, inside the window
 * when there is one, avoiding the reserved times of `blocks`; `null` when nothing fits.
 */
export function firstFreeStart(
  blocks: readonly PlannerTimes[],
  length: number,
  window: PlannerWindow | null,
  step = 15,
): number | null {
  const from = window?.startMinute ?? 0;
  const to = window?.endMinute ?? MINUTES_PER_DAY;
  const start0 = Math.ceil(from / step) * step;
  for (let start = start0; start + length <= to; start += step) {
    const candidate = { start, end: start + length };
    if (blocks.every((b) => !intersects(candidate, reservedRange(b)))) return start;
  }
  return null;
}
