import { Injectable } from '@nestjs/common';
import {
  addDays,
  computeMetrics,
  ENGINE_DATE_MIN,
  metricsRecordRanges,
  type MetricsInput,
} from '@habit/habit-engine';
import type { HabitMetrics } from '@habit/shared-types';
import { HABIT_LIMITS, type HabitMetricsQuery } from '@habit/shared-validation';
import { PrismaService } from '../../database/index.js';
import { engineHabitOf, loadHabitFacts } from './habit-facts.js';
import { fromDbDate, toDbDate } from './habit-mappers.js';
import { HabitNotFoundError, readScheduleContext } from './habit-schedule.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Streaks and consistency metrics of one habit (backlog P3-05, ADR-0034, `docs/metrics.md`).
 *
 * The numbers are computed by the pure engine (`computeMetrics`, `@habit/habit-engine`) from the
 * habit's versions, pauses/vacations and records, as of the user's today in the profile time zone;
 * nothing is stored. Reads are bounded: streaks look back at most
 * `METRICS_LIMITS.historyMaxDays` (five years) from today and the window is ≤ 366 days, and only
 * the records of `metricsRecordRanges` (those spans widened to whole frequency periods) are read,
 * with the columns the engine needs — at most a few thousand narrow rows per request, through the
 * `(habit_id, local_date)` unique index.
 */
@Injectable()
export class HabitMetricsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Metrics of one of the user's habits (archived included, deleted not) for a window. */
  async metrics(
    userId: string,
    habitId: string,
    query: HabitMetricsQuery,
    options: { now?: Date } = {},
  ): Promise<HabitMetrics> {
    if (!UUID.test(habitId) || !UUID.test(userId)) throw new HabitNotFoundError();
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.habit.findFirst({ where: { id: habitId, userId, deletedAt: null } });
      if (!row) throw new HabitNotFoundError();
      const context = await readScheduleContext(tx, userId, now);
      const facts = await loadHabitFacts(tx, row, context.timeZone);
      const range =
        query.from !== undefined && query.to !== undefined
          ? { from: query.from, to: query.to }
          : {
              from: maxDate(
                addDays(context.today, -(HABIT_LIMITS.metricsDefaultWindowDays - 1)),
                ENGINE_DATE_MIN,
              ),
              to: context.today,
            };
      const base = {
        ...engineHabitOf(facts),
        habitType: row.type,
        today: context.today,
        range,
        weekStart: context.weekStart,
        calendar: context.calendar,
      };
      const spans = metricsRecordRanges(base);
      const rows =
        spans.length === 0
          ? []
          : await tx.habitOccurrence.findMany({
              where: {
                habitId,
                OR: spans.map((s) => ({
                  localDate: { gte: toDbDate(s.from), lte: toDbDate(s.to) },
                })),
              },
              select: { localDate: true, value: true, skipped: true },
              orderBy: { localDate: 'asc' },
            });
      const input: MetricsInput = {
        ...base,
        records: rows.map((r) => ({
          localDate: fromDbDate(r.localDate),
          value: r.value === null ? null : r.value.toNumber(),
          skipped: r.skipped,
        })),
      };
      return { habitId, ...computeMetrics(input) };
    });
  }
}

const maxDate = (a: string, b: string): string => (a > b ? a : b);
