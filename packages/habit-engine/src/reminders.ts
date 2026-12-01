/**
 * Reminder definitions of tasks (backlog P4-05, ADR-0044): when one would fire. Nothing here
 * sends anything — notifications (Phase 8) consume these instants.
 *
 * A reminder is a local date and wall-clock time in the user's IANA zone; turning that into an
 * instant needs the zone's offset, which only `Intl` knows. Wall times that do not exist (the
 * hour skipped when DST starts) move forward by the gap; wall times that happen twice (the hour
 * repeated when DST ends) take the earlier instant — Temporal's `compatible` disambiguation.
 */
import type { TaskReminder } from '@habit/shared-types';
import { addDays, isLocalDate, parseLocalDate } from './dates.js';
import { ScheduleInputError } from './errors.js';
import { isTimeZone } from './time-zone.js';

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_MS = 86_400_000;

const wallFormatters = new Map<string, Intl.DateTimeFormat>();

function wallFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = wallFormatters.get(timeZone);
  if (!formatter) {
    if (!isTimeZone(timeZone)) {
      throw new ScheduleInputError('INVALID_TIME_ZONE', 'timeZone must be an IANA time zone');
    }
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    if (wallFormatters.size >= 64) wallFormatters.clear();
    wallFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/** The wall clock at `ms` in `timeZone`, read as if it were UTC (epoch ms, whole seconds). */
export function wallClockMs(ms: number, timeZone: string): number {
  const v: Partial<Record<Intl.DateTimeFormatPartTypes, string>> = {};
  for (const part of wallFormatter(timeZone).formatToParts(ms)) v[part.type] = part.value;
  return Date.UTC(
    Number(v.year),
    Number(v.month) - 1,
    Number(v.day),
    Number(v.hour),
    Number(v.minute),
    Number(v.second),
  );
}

/** True for a local `HH:MM` (00:00..23:59). */
export function isLocalTime(value: unknown): value is string {
  return typeof value === 'string' && TIME.test(value);
}

/**
 * The instant (UTC ISO string) of local `date` at `time` (`HH:MM`) in `timeZone`.
 */
export function zonedInstant(date: string, time: string, timeZone: string): string {
  if (!isLocalDate(date)) throw new ScheduleInputError('INVALID_DATE', 'date must be YYYY-MM-DD');
  const match = TIME.exec(time);
  if (!match) throw new ScheduleInputError('INVALID_INSTANT', 'time must be HH:MM');
  parseLocalDate(date);
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const wall = Date.UTC(y, m - 1, d, Number(match[1]), Number(match[2]));
  // Offsets a day either side cover every transition (none is longer than a day).
  const offsetBefore = wallClockMs(wall - DAY_MS, timeZone) - (wall - DAY_MS);
  const offsetAfter = wallClockMs(wall + DAY_MS, timeZone) - (wall + DAY_MS);
  const candidates = [...new Set([wall - offsetBefore, wall - offsetAfter])].filter(
    (ms) => wallClockMs(ms, timeZone) === wall,
  );
  let ms: number;
  if (candidates.length > 0) ms = Math.min(...candidates);
  else ms = wall - offsetBefore; // skipped wall time: forward by the gap
  return new Date(ms).toISOString();
}

/**
 * When `reminder` fires for a task due on `dueDate` (local) for a user in `timeZone`; `null` when
 * a `before_due` reminder has no due date to count from.
 */
export function reminderInstant(
  reminder: TaskReminder,
  dueDate: string | null,
  timeZone: string,
): string | null {
  if (reminder.kind === 'on_date') return zonedInstant(reminder.date, reminder.time, timeZone);
  if (dueDate === null) return null;
  return zonedInstant(addDays(dueDate, -reminder.daysBefore), reminder.time, timeZone);
}
