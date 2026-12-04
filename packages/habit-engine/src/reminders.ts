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

// ── Reminder scan (P8-07, ADR-0073) ─────────────────────────────────────────────────────────────

/**
 * How the reminder scan decides what is due. A reminder fires when its instant lies in the window
 * `(now − graceMinutes, now]`: the scan runs every five minutes, so each instant is seen by several
 * runs (the dedupe key makes the first one win) and, after downtime, an instant older than the
 * grace window is skipped rather than sent late.
 */
export const REMINDER_SCAN_POLICY = {
  /** How late a reminder may still be sent (after downtime or a slow run). */
  graceMinutes: 30,
  /** Goal deadline reminders: this many days before the target date. */
  goalDaysBefore: [7, 1] as const,
  /** The inactivity nudge: at most one per this many days. */
  inactivityEveryDays: 7,
} as const;

/** Whether `instant` (ISO or epoch ms) lies in `(now − graceMinutes, now]`. */
export function inReminderWindow(
  instant: string | number,
  now: number,
  graceMinutes: number = REMINDER_SCAN_POLICY.graceMinutes,
): boolean {
  const ms = typeof instant === 'number' ? instant : Date.parse(instant);
  return Number.isFinite(ms) && ms <= now && ms > now - graceMinutes * 60_000;
}

/** A local slot (date + time) that fires now, with its instant. */
export interface ReminderSlot {
  /** The local date the reminder belongs to (`YYYY-MM-DD`). */
  date: string;
  /** Local `HH:MM`. */
  time: string;
  /** UTC ISO instant. */
  at: string;
}

/**
 * The daily local `times` (in `timeZone`) whose instant lies in the scan window, each with the
 * local date it belongs to. Only today's and yesterday's local dates can qualify (the window is
 * shorter than a day). DST-safe through {@link zonedInstant}: a skipped wall time fires after the
 * gap, a repeated one at its first occurrence, and the date + time key keeps it to one send.
 */
export function dailyReminderSlots(
  times: readonly string[],
  timeZone: string,
  now: number,
  graceMinutes: number = REMINDER_SCAN_POLICY.graceMinutes,
): ReminderSlot[] {
  const today = localDateOf(now, timeZone);
  const slots: ReminderSlot[] = [];
  for (const date of [addDays(today, -1), today]) {
    for (const time of times) {
      const at = zonedInstant(date, time, timeZone);
      if (inReminderWindow(at, now, graceMinutes)) slots.push({ date, time, at });
    }
  }
  return slots;
}

/** The local date at `ms` in `timeZone` (via the wall clock). */
function localDateOf(ms: number, timeZone: string): string {
  return new Date(wallClockMs(ms, timeZone)).toISOString().slice(0, 10);
}

/** `"07:30"` → 450 (no validation beyond the `HH:MM` shape). */
export function localTimeToMinutes(time: string): number {
  const match = TIME.exec(time);
  if (!match) throw new ScheduleInputError('INVALID_INSTANT', 'time must be HH:MM');
  return Number(match[1]) * 60 + Number(match[2]);
}

/** 450 → `"07:30"`. */
export function minutesToLocalTime(minutes: number): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
}

/** Deterministic dedupe keys of reminder notifications (one notification per key and user). */
export const reminderDedupeKey = {
  habit: (habitId: string, date: string, time: string) => `habit:${habitId}:${date}:${time}`,
  /** Per firing local date and time, so a moved due date reminds again. */
  task: (taskId: string, date: string, time: string) => `task:${taskId}:${date}:${time}`,
  /** Per target date, so a moved deadline reminds again. */
  goal: (goalId: string, targetDate: string, daysBefore: number) =>
    `goal:${goalId}:${targetDate}:${daysBefore}d`,
  focus: (sessionId: string) => `focus:${sessionId}:end`,
  inactivity: (date: string) => `inactivity:${date}`,
} as const;

/**
 * The goal deadline reminders that fire now: for each of
 * {@link REMINDER_SCAN_POLICY.goalDaysBefore}, the target date minus that many days at the user's
 * reminder `time`.
 */
export function goalReminderSlots(
  targetDate: string,
  time: string,
  timeZone: string,
  now: number,
  graceMinutes: number = REMINDER_SCAN_POLICY.graceMinutes,
): { daysBefore: number; slot: ReminderSlot }[] {
  const out: { daysBefore: number; slot: ReminderSlot }[] = [];
  for (const daysBefore of REMINDER_SCAN_POLICY.goalDaysBefore) {
    const date = addDays(targetDate, -daysBefore);
    const at = zonedInstant(date, time, timeZone);
    if (inReminderWindow(at, now, graceMinutes)) out.push({ daysBefore, slot: { date, time, at } });
  }
  return out;
}

/** When a running focus session's planned time is up (epoch ms), counting paused time. */
export function focusPlannedEnd(startedAt: number, pausedMs: number, plannedMinutes: number) {
  return startedAt + pausedMs + plannedMinutes * 60_000;
}
