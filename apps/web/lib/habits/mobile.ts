import type { HabitDayStatus, HabitWeek, HabitWeekRow } from '@habit/shared-types';

/**
 * Pure helpers of the mobile habits screen (backlog P3-08, ADR-0036): the layout switch, the week
 * strip's swipe model, the selected day and each day's progress.
 */

/**
 * The matrix needs at least this width; below it the phone layout (week strip + habit cards)
 * renders instead. Tailwind's `md` breakpoint (48rem = 768 px), the same edge where the app's
 * bottom bar gives way to the icon rail.
 */
export const WIDE_LAYOUT_QUERY = '(min-width: 48rem)';

/** A horizontal swipe must travel this far (CSS px) to change the week. */
export const SWIPE_THRESHOLD = 48;

export type WeekStep = 'previous' | 'next';

/**
 * The week a finished swipe asks for, or `null` for a tap, a short drag or a mostly vertical one.
 * Content follows the finger: dragging towards the inline start reveals the following week — in
 * LTR a swipe to the left (dx < 0) is "next"; in RTL, where the week runs right to left, a swipe
 * to the right (dx > 0) is "next".
 */
export function swipeStep(dx: number, dy: number, dir: 'ltr' | 'rtl'): WeekStep | null {
  if (Math.abs(dx) < SWIPE_THRESHOLD || Math.abs(dx) <= Math.abs(dy) * 1.5) return null;
  const towardsStart = dir === 'rtl' ? dx > 0 : dx < 0;
  return towardsStart ? 'next' : 'previous';
}

/**
 * The day (0..6) shown: the one the user picked, else today when the week holds it, else the
 * week's last day (a past week opens on its most recent day).
 */
export function selectedIndexOf(week: HabitWeek, picked: number | null): number {
  if (picked !== null) return Math.max(0, Math.min(6, picked));
  const today = week.habits[0]?.days.findIndex((d) => d.date === week.today) ?? -1;
  if (today >= 0) return today;
  if (week.from <= week.today && week.today <= week.to) {
    // No habits yet: count the days.
    const from = Date.parse(`${week.from}T00:00:00Z`);
    const now = Date.parse(`${week.today}T00:00:00Z`);
    return Math.round((now - from) / 86_400_000);
  }
  return week.today < week.from ? 0 : 6;
}

const isScheduled = (day: HabitDayStatus) =>
  day.scheduleState === 'due' || day.scheduleState === 'flexible';

/**
 * One day's progress across the shown habits: `scheduled` counts habits due (or flexible) that
 * day, `completed` those completed. Skipped, paused, unscheduled and untracked days are left out.
 */
export function dayProgress(
  rows: readonly HabitWeekRow[],
  index: number,
): { completed: number; scheduled: number } {
  let completed = 0;
  let scheduled = 0;
  for (const row of rows) {
    const day = row.days[index];
    if (!day || !isScheduled(day) || day.status === 'skipped') continue;
    scheduled += 1;
    if (day.status === 'completed') completed += 1;
  }
  return { completed, scheduled };
}

/** The frequency period a day belongs to, else (for a day outside one) today's or the last one. */
export function periodOfDay(row: HabitWeekRow, index: number) {
  if (row.periods.length === 0) return null;
  const own = row.days[index]?.period;
  if (own !== null && own !== undefined) return row.periods[own] ?? null;
  const today = row.days.find((d) => d.timing === 'today' && d.period !== null);
  return row.periods[today?.period ?? row.periods.length - 1] ?? null;
}
