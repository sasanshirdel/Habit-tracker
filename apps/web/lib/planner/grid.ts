import { addDays, isoWeekday } from '@habit/habit-engine';
import { getIntlLocale, type WeekStart } from '@habit/localization';
import type {
  PlannerBlock,
  PlannerConflict,
  PlannerConflictType,
  PlannerDay,
  Task,
} from '@habit/shared-types';
import type { Direction } from '@/lib/i18n/config';

/**
 * Pure helpers of the planner screen (backlog P4-07, ADR-0045): the time grid's geometry, week
 * ranges, time labels in the user's digits, keyboard steps (mirrored in RTL) and which tasks are
 * still unscheduled. UX only: the API decides the conflicts.
 */

/** Grid snap in minutes (moves, resizes and drops land on quarter hours). */
export const SNAP_MINUTES = 15;
/** Height of one hour of the grid (CSS px). */
export const HOUR_PX = 64;
export const PX_PER_MINUTE = HOUR_PX / 60;
/** Smallest drawn block (CSS px), so its controls keep a 44 px target. */
export const MIN_BLOCK_PX = 44;
/** Pointer travel before a press becomes a drag (CSS px). */
export const DRAG_THRESHOLD = 6;
/** Length of a planned task without an estimate (minutes). */
export const DEFAULT_BLOCK_MINUTES = 30;

export const PLANNER_VIEWS = ['day', 'week'] as const;
export type PlannerViewMode = (typeof PLANNER_VIEWS)[number];

export function parsePlannerView(value: string | null): PlannerViewMode {
  return value === 'day' ? 'day' : 'week';
}

const WEEK_START_ISO: Record<WeekStart, number> = { monday: 1, saturday: 6, sunday: 7 };

/** The seven dates of the week holding `date`, starting on the user's week start. */
export function weekDates(date: string, weekStart: WeekStart): string[] {
  const offset = (isoWeekday(date) - WEEK_START_ISO[weekStart] + 7) % 7;
  const first = addDays(date, -offset);
  return Array.from({ length: 7 }, (_, i) => addDays(first, i));
}

/** ISO weekdays in the user's week order (for the availability form). */
export function weekdayOrder(weekStart: WeekStart): number[] {
  const first = WEEK_START_ISO[weekStart];
  return Array.from({ length: 7 }, (_, i) => ((first - 1 + i) % 7) + 1);
}

/**
 * The hours the grid shows: 07:00–20:00 at least, widened (to whole hours) to every available
 * window and block of the days shown.
 */
export function gridRange(
  days: readonly Pick<PlannerDay, 'startMinute' | 'endMinute'>[],
  blocks: readonly Pick<PlannerBlock, 'startMinute' | 'endMinute'>[],
): { startMinute: number; endMinute: number } {
  let start = 7 * 60;
  let end = 20 * 60;
  for (const d of days) {
    if (d.startMinute !== null) start = Math.min(start, d.startMinute);
    if (d.endMinute !== null) end = Math.max(end, d.endMinute);
  }
  for (const b of blocks) {
    start = Math.min(start, b.startMinute);
    end = Math.max(end, b.endMinute);
  }
  return {
    startMinute: Math.floor(start / 60) * 60,
    endMinute: Math.min(1440, Math.ceil(end / 60) * 60),
  };
}

/** "09:30" in the locale's digits ("۰۹:۳۰" in fa); 1440 is "24:00". */
export function formatMinute(minute: number, locale: string): string {
  const nf = new Intl.NumberFormat(getIntlLocale(locale as 'en' | 'fa'), {
    minimumIntegerDigits: 2,
    useGrouping: false,
  });
  return `${nf.format(Math.floor(minute / 60))}:${nf.format(minute % 60)}`;
}

/** "HH:MM" (Latin digits) for `<input type="time">`. */
export function toTimeInput(minute: number): string {
  const m = Math.min(minute, 1439);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

/** Minutes of an `<input type="time">` value; `null` when empty or malformed. */
export function fromTimeInput(value: string): number | null {
  const m = /^(\d{2}):(\d{2})/.exec(value);
  if (!m) return null;
  const hours = Number(m[1]);
  const minutes = Number(m[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/**
 * The keyboard step of a carried block: Up/Down move it by one snap, Left/Right by a day — in
 * reading direction, so in RTL ArrowLeft is the next day. `null` for any other key.
 */
export function keyboardStep(
  key: string,
  dir: Direction,
): { minutes: number; days: number } | null {
  const forward = dir === 'rtl' ? 'ArrowLeft' : 'ArrowRight';
  const back = dir === 'rtl' ? 'ArrowRight' : 'ArrowLeft';
  switch (key) {
    case 'ArrowUp':
      return { minutes: -SNAP_MINUTES, days: 0 };
    case 'ArrowDown':
      return { minutes: SNAP_MINUTES, days: 0 };
    case forward:
      return { minutes: 0, days: 1 };
    case back:
      return { minutes: 0, days: -1 };
    default:
      return null;
  }
}

/** Whole hours and the remaining minutes of a duration. */
export function durationParts(minutes: number): { hours: number; minutes: number } {
  return { hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}

/** The conflict types of each block (a day's `over_capacity` has no blocks). */
export function conflictsByBlock(
  conflicts: readonly PlannerConflict[],
): Map<string, PlannerConflictType[]> {
  const map = new Map<string, PlannerConflictType[]>();
  for (const c of conflicts) {
    for (const id of c.blockIds) {
      const list = map.get(id) ?? [];
      if (!list.includes(c.type)) list.push(c.type);
      map.set(id, list);
    }
  }
  return map;
}

/** Open tasks (todo / in progress) with no block in the days shown, in the list's order. */
export function unscheduledTasks(
  tasks: readonly Task[],
  blocks: readonly Pick<PlannerBlock, 'taskId'>[],
): Task[] {
  const planned = new Set(blocks.map((b) => b.taskId).filter((id): id is string => id !== null));
  return tasks.filter(
    (t) => (t.status === 'todo' || t.status === 'in_progress') && !planned.has(t.id),
  );
}

/** Length of a new block for a task: its estimate rounded up to the snap, at most 8 h. */
export function blockLengthFor(task: Pick<Task, 'estimatedMinutes'>): number {
  const estimate = task.estimatedMinutes ?? DEFAULT_BLOCK_MINUTES;
  return Math.min(480, Math.max(SNAP_MINUTES, Math.ceil(estimate / SNAP_MINUTES) * SNAP_MINUTES));
}

/**
 * Side-by-side lanes for overlapping blocks of one day: each block gets the first lane free at
 * its start (blocks sorted by start), so overlaps stay visible.
 */
export function laneOf(blocks: readonly Pick<PlannerBlock, 'id' | 'startMinute' | 'endMinute'>[]) {
  const lanes = new Map<string, number>();
  const ends: number[] = [];
  const sorted = [...blocks].sort(
    (a, b) => a.startMinute - b.startMinute || (a.id < b.id ? -1 : 1),
  );
  for (const b of sorted) {
    let lane = ends.findIndex((end) => end <= b.startMinute);
    if (lane === -1) lane = ends.length;
    ends[lane] = b.endMinute;
    lanes.set(b.id, lane);
  }
  return lanes;
}
