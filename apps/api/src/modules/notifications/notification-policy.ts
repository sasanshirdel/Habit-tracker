import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CHANNELS,
  type NotificationCategory,
  type NotificationChannel,
  type NotificationChannelToggles,
  type NotificationQuietHours,
  type NotificationReminderSettings,
} from '@habit/shared-types';
import { localDateAt, zonedInstant } from '@habit/habit-engine';

/**
 * Pure rules of notifications (backlog P8-04, ADR-0070): the default preference matrix, how stored
 * choices resolve onto it, and quiet hours in the user's IANA time zone. No I/O.
 */

/**
 * Defaults when the user chose nothing: in-app on for every category; push and email off (they
 * become available with #73 / #74 and stay opt-in then).
 */
export const DEFAULT_CHANNELS: NotificationChannelToggles = {
  in_app: true,
  push: false,
  email: false,
};

/** Quiet hours when never set: off, 22:00 → 07:00 offered as the starting window. */
export const DEFAULT_QUIET_HOURS = { enabled: false, startMinute: 22 * 60, endMinute: 7 * 60 };

export interface StoredPreference {
  category: string;
  channel: string;
  enabled: boolean;
}

const isCategory = (v: string): v is NotificationCategory =>
  (NOTIFICATION_CATEGORIES as readonly string[]).includes(v);
const isChannel = (v: string): v is NotificationChannel =>
  (NOTIFICATION_CHANNELS as readonly string[]).includes(v);

/** The full category × channel matrix: defaults overlaid with the user's stored rows. */
export function resolvePreferences(
  rows: readonly StoredPreference[],
): Record<NotificationCategory, NotificationChannelToggles> {
  const matrix = Object.fromEntries(
    NOTIFICATION_CATEGORIES.map((c) => [c, { ...DEFAULT_CHANNELS }]),
  ) as Record<NotificationCategory, NotificationChannelToggles>;
  for (const row of rows) {
    if (isCategory(row.category) && isChannel(row.channel)) {
      matrix[row.category][row.channel] = row.enabled;
    }
  }
  return matrix;
}

/** `HH:MM` → minutes after midnight. */
export function toMinute(time: string): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  if (!m) throw new RangeError('Not a HH:MM time of day');
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Minutes after midnight → `HH:MM`. */
export function fromMinute(minute: number): string {
  const h = Math.floor(minute / 60);
  const m = minute % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function toQuietHours(
  row: {
    quietHoursEnabled: boolean;
    quietStartMinute: number;
    quietEndMinute: number;
  } | null,
): NotificationQuietHours {
  const r = row ?? {
    quietHoursEnabled: DEFAULT_QUIET_HOURS.enabled,
    quietStartMinute: DEFAULT_QUIET_HOURS.startMinute,
    quietEndMinute: DEFAULT_QUIET_HOURS.endMinute,
  };
  return {
    enabled: r.quietHoursEnabled,
    start: fromMinute(r.quietStartMinute),
    end: fromMinute(r.quietEndMinute),
  };
}

/** Reminder defaults when never set (P8-07, ADR-0073): 09:00, inactivity nudge off, 3 days. */
export const DEFAULT_REMINDER_SETTINGS = { minute: 9 * 60, inactivity: false, inactivityDays: 3 };

export function toReminderSettings(
  row: { reminderMinute: number; inactivityEnabled: boolean; inactivityDays: number } | null,
): NotificationReminderSettings {
  return {
    time: fromMinute(row?.reminderMinute ?? DEFAULT_REMINDER_SETTINGS.minute),
    inactivity: row?.inactivityEnabled ?? DEFAULT_REMINDER_SETTINGS.inactivity,
    inactivityDays: row?.inactivityDays ?? DEFAULT_REMINDER_SETTINGS.inactivityDays,
  };
}

const minuteFormatters = new Map<string, Intl.DateTimeFormat>();

/** Local minutes after midnight of `at` in `timeZone`. */
export function localMinuteAt(at: Date, timeZone: string): number {
  let f = minuteFormatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      numberingSystem: 'latn',
    });
    if (minuteFormatters.size >= 64) minuteFormatters.clear();
    minuteFormatters.set(timeZone, f);
  }
  let hour = 0;
  let minute = 0;
  for (const part of f.formatToParts(at)) {
    if (part.type === 'hour') hour = Number(part.value);
    if (part.type === 'minute') minute = Number(part.value);
  }
  return hour * 60 + minute;
}

function addLocalDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * When the quiet hours that contain `now` end, or `null` when `now` is outside them (or they are
 * off). The window is `[start, end)` in local wall-clock time of `timeZone` and crosses midnight
 * when `start > end` (22:00 → 07:00). The end instant comes from `zonedInstant`, so a DST change
 * inside the window is handled (a skipped end time moves forward by the gap).
 */
export function quietHoursEnd(
  now: Date,
  quiet: NotificationQuietHours,
  timeZone: string,
): Date | null {
  if (!quiet.enabled) return null;
  const start = toMinute(quiet.start);
  const end = toMinute(quiet.end);
  if (start === end) return null;
  const minute = localMinuteAt(now, timeZone);
  const crosses = start > end;
  const inside = crosses ? minute >= start || minute < end : minute >= start && minute < end;
  if (!inside) return null;
  const today = localDateAt(now, timeZone);
  // Before midnight in a window that crosses it, the window ends tomorrow.
  const endDate = crosses && minute >= start ? addLocalDays(today, 1) : today;
  return new Date(zonedInstant(endDate, quiet.end, timeZone));
}
