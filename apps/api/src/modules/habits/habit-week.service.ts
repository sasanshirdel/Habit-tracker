import { Injectable } from '@nestjs/common';
import {
  addDays,
  computeMetrics,
  computeStatuses,
  ENGINE_DATE_MAX,
  ENGINE_DATE_MIN,
  localDateAt,
  metricsRecordRanges,
  periodContaining,
  statusRecordRange,
  type StatusVersionInput,
} from '@habit/habit-engine';
import {
  HABIT_WEEK_MAX_HABITS,
  HABIT_WEEK_RECENT_DAYS,
  type HabitDayStatus,
  type HabitPeriodStatus,
  type HabitWeek,
  type HabitWeekRow,
  type HabitWeekSummary,
} from '@habit/shared-types';
import type { HabitWeekQuery } from '@habit/shared-validation';
import { PrismaService } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { fromDbDate, toDbDate, toHabit, toScheduleVersion } from './habit-mappers.js';
import { readScheduleContext } from './habit-schedule.service.js';
import { currentVersionIdOn } from './habit.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class HabitWeekUserError extends Error {
  override readonly name = 'HabitWeekUserError';
}

/**
 * Completed ÷ scheduled for one week over all rows (ADR-0035): every scheduled day of a day-based
 * habit counts (Completed, Missed or Due — skipped, paused and unscheduled days do not), future
 * days included, so the figure reads as "how much of this week is done"; a frequency habit counts
 * each **weekly** period that ends inside the week with its target and its completions up to that
 * target. Monthly frequency periods are left out (they do not belong to one week).
 */
export function summarizeWeek(
  rows: readonly { days: readonly HabitDayStatus[]; periods: readonly HabitPeriodStatus[] }[],
  week: { from: string; to: string },
): HabitWeekSummary {
  let scheduled = 0;
  let completed = 0;
  for (const row of rows) {
    if (row.periods.length > 0 || row.days.some((d) => d.period !== null)) {
      for (const period of row.periods) {
        if (period.kind !== 'week' || period.end < week.from || period.end > week.to) continue;
        scheduled += period.target;
        completed += Math.min(period.completed, period.target);
      }
      continue;
    }
    for (const day of row.days) {
      if (day.status === 'completed' || day.status === 'missed' || day.status === 'due') {
        scheduled += 1;
        if (day.status === 'completed') completed += 1;
      }
    }
  }
  return { scheduled, completed, rate: scheduled === 0 ? null : completed / scheduled };
}

/**
 * The weekly matrix in one read (backlog P3-07, ADR-0035): for every active habit of the user (in
 * their sort order, optionally one category) the statuses of the seven days of a week, the
 * frequency periods those days belong to, the current and longest streak and the completion rate
 * of the last {@link HABIT_WEEK_RECENT_DAYS} days — the same numbers `GET /habits/{id}/statuses`
 * and `GET /habits/{id}/metrics` give, computed by the same engine functions.
 *
 * Bounded: one read of the preferences, one of the habits (≤ {@link HABIT_WEEK_MAX_HABITS}), one
 * of their versions, one of the pauses/vacations and one of the records — only the spans the
 * engine asks for (`statusRecordRange` of the week, `metricsRecordRanges` of the recent window and
 * the capped streak history), narrow columns, through the `(habit_id, local_date)` unique index.
 * Five queries, whatever the number of habits (no N+1).
 */
@Injectable()
export class HabitWeekService {
  constructor(private readonly prisma: PrismaService) {}

  async week(
    userId: string,
    query: HabitWeekQuery,
    options: { now?: Date } = {},
  ): Promise<HabitWeek> {
    if (!UUID.test(userId)) throw new HabitWeekUserError('Not a user id');
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      const context = await readScheduleContext(tx, userId, now);
      const settings = { weekStart: context.weekStart, calendar: context.calendar };
      const anchor = clampDate(query.start ?? context.today);
      const week = periodContaining(anchor, 'week', settings);
      const from = maxDate(week.start, ENGINE_DATE_MIN);
      const to = minDate(week.end, ENGINE_DATE_MAX);
      const recentTo = context.today;
      const recentFrom = maxDate(addDays(recentTo, -(HABIT_WEEK_RECENT_DAYS - 1)), ENGINE_DATE_MIN);

      const where: Prisma.HabitWhereInput = { userId, deletedAt: null, archivedAt: null };
      if (query.categoryId === 'none') where.categoryId = null;
      else if (query.categoryId !== undefined) where.categoryId = query.categoryId;
      const habitRows = await tx.habit.findMany({
        where,
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        take: HABIT_WEEK_MAX_HABITS + 1,
      });
      const truncated = habitRows.length > HABIT_WEEK_MAX_HABITS;
      const habits = habitRows.slice(0, HABIT_WEEK_MAX_HABITS);
      const base = {
        today: context.today,
        from,
        to,
        weekStart: context.weekStart,
        calendar: context.calendar,
        recentFrom,
        recentTo,
        truncated,
      };
      if (habits.length === 0) {
        return { ...base, habits: [], summary: { scheduled: 0, completed: 0, rate: null } };
      }
      const ids = habits.map((h) => h.id);

      const versionRows = await tx.habitScheduleVersion.findMany({
        where: { habitId: { in: ids } },
        orderBy: [{ habitId: 'asc' }, { effectiveFrom: 'asc' }],
      });
      const versionsByHabit = new Map<string, ReturnType<typeof toScheduleVersion>[]>();
      for (const row of versionRows) {
        const list = versionsByHabit.get(row.habitId) ?? [];
        list.push(toScheduleVersion(row));
        versionsByHabit.set(row.habitId, list);
      }
      // The habits' own pauses and the user's vacations (habit_id null) apply together.
      const pauseRows = await tx.habitPause.findMany({
        where: { userId, OR: [{ habitId: { in: ids } }, { habitId: null }] },
        orderBy: { startsOn: 'asc' },
      });
      const pausesOf = (habitId: string) =>
        pauseRows
          .filter((p) => p.habitId === null || p.habitId === habitId)
          .map((p) => ({
            startsOn: fromDbDate(p.startsOn),
            endsOn: p.endsOn === null ? null : fromDbDate(p.endsOn),
          }));

      const inputs = habits.map((row) => {
        const versions = versionsByHabit.get(row.id) ?? [];
        const engineVersions: StatusVersionInput[] = versions.map(
          ({ createdAt: _createdAt, ...version }) => version,
        );
        const habit = {
          startsOn: fromDbDate(row.startsOn),
          endsOn: row.endsOn === null ? null : fromDbDate(row.endsOn),
          archivedOn:
            row.archivedAt === null ? null : localDateAt(row.archivedAt, context.timeZone),
          versions: engineVersions,
          pauses: pausesOf(row.id),
        };
        const statusBase = { ...habit, range: { from, to } };
        const metricsBase = {
          ...habit,
          habitType: row.type,
          today: context.today,
          range: { from: recentFrom, to: recentTo },
          ...settings,
        };
        const spans = [statusRecordRange(statusBase), ...metricsRecordRanges(metricsBase)];
        return { row, versions, statusBase, metricsBase, spans };
      });

      const spanFilters = inputs.flatMap(({ row, spans }) =>
        spans.map((s) => ({
          habitId: row.id,
          localDate: { gte: toDbDate(s.from), lte: toDbDate(s.to) },
        })),
      );
      const recordRows = await tx.habitOccurrence.findMany({
        where: { OR: spanFilters },
        select: { habitId: true, localDate: true, value: true, skipped: true, version: true },
        orderBy: [{ habitId: 'asc' }, { localDate: 'asc' }],
      });
      const recordsByHabit = new Map<
        string,
        { localDate: string; value: number | null; skipped: boolean; version: number }[]
      >();
      for (const r of recordRows) {
        const list = recordsByHabit.get(r.habitId) ?? [];
        const localDate = fromDbDate(r.localDate);
        // Spans may overlap: keep each day once.
        if (list.at(-1)?.localDate !== localDate) {
          list.push({
            localDate,
            value: r.value === null ? null : r.value.toNumber(),
            skipped: r.skipped,
            version: r.version,
          });
        }
        recordsByHabit.set(r.habitId, list);
      }

      const rows: HabitWeekRow[] = inputs.map(({ row, versions, statusBase, metricsBase }) => {
        const stored = recordsByHabit.get(row.id) ?? [];
        const records = stored.map(({ localDate, value, skipped }) => ({
          localDate,
          value,
          skipped,
        }));
        const statuses = computeStatuses({
          ...statusBase,
          habitType: row.type,
          records,
          today: context.today,
        });
        const metrics = computeMetrics({ ...metricsBase, records });
        const versionOf = new Map(stored.map((r) => [r.localDate, r.version]));
        const currentVersionId = currentVersionIdOn(versions, context.today);
        const used = new Set<string>(
          statuses.days.map((d) => d.versionId).filter((id): id is string => id !== null),
        );
        if (currentVersionId) used.add(currentVersionId);
        return {
          habit: toHabit(row),
          currentVersionId,
          versions: versions.filter((v) => used.has(v.id)),
          days: statuses.days,
          recordVersions: statuses.days.map((d) => versionOf.get(d.date) ?? null),
          periods: statuses.periods,
          currentStreak: metrics.currentStreak,
          longestStreak: metrics.longestStreak,
          recent: metrics.completion,
        };
      });
      return { ...base, habits: rows, summary: summarizeWeek(rows, { from, to }) };
    });
  }
}

const maxDate = (a: string, b: string): string => (a > b ? a : b);
const minDate = (a: string, b: string): string => (a < b ? a : b);
/** Keeps a week anchor inside the engine window, so its week can always be computed. */
const clampDate = (date: string): string =>
  minDate(maxDate(date, addDays(ENGINE_DATE_MIN, 6)), addDays(ENGINE_DATE_MAX, -6));
