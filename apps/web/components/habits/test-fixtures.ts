import { addDays } from '@habit/habit-engine';
import type {
  Habit,
  HabitDayStatus,
  HabitScheduleVersion,
  HabitType,
  HabitWeek,
  HabitWeekRow,
} from '@habit/shared-types';

/** Test data for the habits screen (P3-07): a week from Monday 2026-11-23, today = Saturday. */
export const FROM = '2026-11-23';
export const TODAY = '2026-11-28';

export function day(date: string, over: Partial<HabitDayStatus> = {}): HabitDayStatus {
  const timing = date < TODAY ? 'past' : date === TODAY ? 'today' : 'future';
  return {
    date,
    status: 'due',
    timing,
    scheduleState: 'due',
    inactiveReason: null,
    pausedState: null,
    versionId: 'v-1',
    graceDays: 0,
    record: null,
    progress: null,
    openUntil: date,
    period: null,
    ...over,
  };
}

let seq = 0;

export function habitRow(
  name: string,
  type: HabitType = 'binary',
  over: {
    days?: Partial<HabitDayStatus>[];
    target?: HabitScheduleVersion['target'];
    unit?: string | null;
    version?: Partial<HabitScheduleVersion>;
    habit?: Partial<Habit>;
  } = {},
): HabitWeekRow {
  const id = `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
  const versionId = `v-${id}`;
  const version: HabitScheduleVersion = {
    id: versionId,
    effectiveFrom: '2026-11-01',
    effectiveTo: null,
    schedule:
      type === 'frequency'
        ? { kind: 'times_per_period', period: 'week', timesPerPeriod: 3 }
        : { kind: 'daily' },
    target: over.target ?? null,
    graceDays: 0,
    weekStart: 'monday',
    calendar: 'gregorian',
    createdAt: '2026-11-01T00:00:00.000Z',
    ...over.version,
  };
  const days = Array.from({ length: 7 }, (_, i) =>
    day(addDays(FROM, i), { versionId, ...(over.days?.[i] ?? {}) }),
  );
  return {
    habit: {
      id,
      categoryId: null,
      goalId: null,
      type,
      name,
      description: null,
      unit: over.unit ?? null,
      icon: null,
      color: 'teal',
      startsOn: '2026-11-01',
      endsOn: null,
      preferredTime: null,
      reminderTimes: [],
      position: seq,
      version: 1,
      archivedAt: null,
      deletedAt: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      ...over.habit,
    },
    currentVersionId: versionId,
    versions: [version],
    days,
    recordVersions: days.map((d) => (d.record ? 1 : null)),
    periods: [],
    currentStreak: { length: 2, start: '2026-11-26', end: '2026-11-27', truncated: false },
    longestStreak: { length: 5, start: '2026-11-01', end: '2026-11-05', truncated: false },
    recent: { completed: 3, missed: 1, skipped: 0, open: 1, rate: 0.75 },
  };
}

export function week(rows: HabitWeekRow[], over: Partial<HabitWeek> = {}): HabitWeek {
  return {
    today: TODAY,
    from: FROM,
    to: addDays(FROM, 6),
    weekStart: 'monday',
    calendar: 'gregorian',
    recentFrom: addDays(TODAY, -29),
    recentTo: TODAY,
    habits: rows,
    summary: { scheduled: 10, completed: 4, rate: 0.4 },
    truncated: false,
    ...over,
  };
}
