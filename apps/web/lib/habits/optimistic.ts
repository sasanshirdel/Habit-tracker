import { judgeValue } from '@habit/habit-engine';
import type {
  HabitCheckInAction,
  HabitCheckInResult,
  HabitDayStatus,
  HabitWeek,
  HabitWeekRow,
} from '@habit/shared-types';

/**
 * Optimistic check-ins of the weekly matrix (backlog P3-07, ADR-0035). Pure functions over the
 * cached `HabitWeek`: the cell shows its likely new state at once; the API's answer (or, on an
 * error, the cell as it was) replaces it. Only the one day changes — streaks, periods and the week
 * summary wait for the refetch that follows the last pending check-in.
 */

export interface CellChange {
  habitId: string;
  date: string;
  action: HabitCheckInAction;
  value?: number;
}

/**
 * The status a day would most likely get from this change (the API decides; ADR-0031): a met
 * target completes it, a skip excuses it, otherwise it is Due while still open (today, or within
 * its grace days up to `openUntil`) and Missed after; paused and unscheduled days keep their
 * status whatever is recorded.
 */
export function predictDay(
  row: HabitWeekRow,
  day: HabitDayStatus,
  change: CellChange,
  today: string,
): HabitDayStatus {
  const scheduled = day.scheduleState === 'due' || day.scheduleState === 'flexible';
  const open = day.openUntil !== null ? day.openUntil >= today : day.date >= today;
  const unmet: HabitDayStatus['status'] = open ? 'due' : 'missed';
  const keep = (status: HabitDayStatus['status']): HabitDayStatus['status'] => {
    if (day.scheduleState === 'paused') return 'paused';
    return scheduled ? status : 'not_scheduled';
  };
  switch (change.action) {
    case 'skip':
      return {
        ...day,
        status: keep('skipped'),
        record: { value: null, skipped: true },
        progress: null,
      };
    case 'clear':
      return { ...day, status: keep(unmet), record: null, progress: null };
    case 'set': {
      const value = change.value ?? 1;
      const version = row.versions.find((v) => v.id === day.versionId);
      let progress: HabitDayStatus['progress'];
      try {
        progress = judgeValue(row.habit.type, version?.target ?? null, value);
      } catch {
        progress = null;
      }
      const met = progress?.met ?? value >= 1;
      const atMost = version?.target?.comparison === 'at_most';
      const status = met ? 'completed' : atMost ? 'missed' : unmet;
      return { ...day, status: keep(status), record: { value, skipped: false }, progress };
    }
  }
}

function mapRow(
  week: HabitWeek,
  habitId: string,
  update: (row: HabitWeekRow) => HabitWeekRow,
): HabitWeek {
  let changed = false;
  const habits = week.habits.map((row) => {
    if (row.habit.id !== habitId) return row;
    changed = true;
    return update(row);
  });
  return changed ? { ...week, habits } : week;
}

/** The week with one cell predicted. Unchanged (same object) when the cell is not in it. */
export function applyOptimistic(week: HabitWeek, change: CellChange): HabitWeek {
  return mapRow(week, change.habitId, (row) => {
    const index = row.days.findIndex((d) => d.date === change.date);
    if (index < 0) return row;
    const days = row.days.slice();
    days[index] = predictDay(row, row.days[index]!, change, week.today);
    return { ...row, days };
  });
}

/** The week with the API's answer for one cell: its status, period and record version. */
export function applyResult(
  week: HabitWeek,
  habitId: string,
  result: HabitCheckInResult,
): HabitWeek {
  return mapRow(week, habitId, (row) => {
    const index = row.days.findIndex((d) => d.date === result.day.date);
    if (index < 0) return row;
    const days = row.days.slice();
    const recordVersions = row.recordVersions.slice();
    days[index] = result.day;
    recordVersions[index] = result.occurrence?.version ?? null;
    let periods = row.periods;
    if (result.period && result.day.period !== null) {
      periods = row.periods.slice();
      periods[result.day.period] = result.period;
    }
    return { ...row, days, recordVersions, periods };
  });
}

/** The week with one cell put back as it was in `previous` (rollback after an error). */
export function restoreCell(
  week: HabitWeek,
  previous: HabitWeek,
  habitId: string,
  date: string,
): HabitWeek {
  const before = previous.habits.find((r) => r.habit.id === habitId);
  const index = before?.days.findIndex((d) => d.date === date) ?? -1;
  if (!before || index < 0) return week;
  return mapRow(week, habitId, (row) => {
    const at = row.days.findIndex((d) => d.date === date);
    if (at < 0) return row;
    const days = row.days.slice();
    const recordVersions = row.recordVersions.slice();
    days[at] = before.days[index]!;
    recordVersions[at] = before.recordVersions[index] ?? null;
    return { ...row, days, recordVersions };
  });
}

/** What one tap on a yes/no (binary or frequency) cell does: clear a done day, else mark it done. */
export function toggleChange(row: HabitWeekRow, day: HabitDayStatus): CellChange {
  const done = day.record !== null && !day.record.skipped && (day.record.value ?? 0) >= 1;
  return done
    ? { habitId: row.habit.id, date: day.date, action: 'clear' }
    : { habitId: row.habit.id, date: day.date, action: 'set', value: 1 };
}

/** Days a check-in may touch: not in the future, tracked (not before start / after end). */
export function isEditableDay(day: HabitDayStatus): boolean {
  return day.timing !== 'future' && day.scheduleState !== 'inactive';
}
