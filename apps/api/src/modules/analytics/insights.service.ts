import { Injectable } from '@nestjs/common';
import {
  addDays,
  closedWeeks,
  detectInsights,
  INSIGHT_RULES,
  INSIGHT_RULES_VERSION,
  INSIGHT_WINDOW_WEEKS,
  localDateAt,
  type AnalyticsInput,
} from '@habit/habit-engine';
import { INSIGHT_LIMITS, type InsightsResponse } from '@habit/shared-types';
import { PrismaService } from '../../database/index.js';
import { Prisma } from '../../generated/prisma/client.js';
import { fromDbDate, readScheduleContext, toDbDate } from '../habits/index.js';
import { loadAnalyticsInput } from './analytics-data.js';

/**
 * `GET /insights` (backlog P6-03, ADR-0057): the pure detectors of `@habit/habit-engine` over the
 * caller's own habits and tasks, computed on read — nothing is stored. Reads the same rows as the
 * metric registry (`loadAnalyticsInput`: habits, goals, tasks, focus — never wellbeing or journal,
 * ADR-0053) for the detectors' window of closed weeks, plus the open tasks due within the
 * overload horizon. One repeatable-read transaction, so every number comes from one snapshot.
 */
@Injectable()
export class InsightsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(userId: string, options: { now?: Date } = {}): Promise<InsightsResponse> {
    const now = options.now ?? new Date();
    return this.prisma.$transaction(
      async (tx) => {
        const context = await readScheduleContext(tx, userId, now);
        const { today, timeZone } = context;
        const from = closedWeeks(context, INSIGHT_WINDOW_WEEKS)[0]!.start;
        const loaded = await loadAnalyticsInput(tx, userId, context, { from, to: today });
        // Open tasks due after today within the overload horizon (the loader stops at today).
        const horizonEnd = addDays(today, INSIGHT_RULES.overload.horizonDays - 1);
        const upcoming = await tx.task.findMany({
          where: {
            userId,
            deletedAt: null,
            archivedAt: null,
            status: { in: ['todo', 'in_progress'] },
            dueDate: { gt: toDbDate(today), lte: toDbDate(horizonEnd) },
          },
          select: { id: true, status: true, createdAt: true, dueDate: true },
          orderBy: { id: 'asc' },
        });
        const known = new Set(loaded.tasks.map((t) => t.id));
        const input: AnalyticsInput = {
          ...loaded,
          tasks: [
            ...loaded.tasks,
            ...upcoming
              .filter((t) => !known.has(t.id))
              .map((t) => ({
                id: t.id,
                status: t.status,
                createdOn: localDateAt(t.createdAt, timeZone),
                dueDate: t.dueDate === null ? null : fromDbDate(t.dueDate),
                completedOn: null,
                archivedOn: null,
              })),
          ],
        };
        const insights = detectInsights(input, { maxInsights: INSIGHT_LIMITS.maxInsights });
        const habitIds = [
          ...new Set(insights.flatMap((i) => (i.subject.kind === 'habit' ? [i.subject.id!] : []))),
        ];
        const names =
          habitIds.length === 0
            ? new Map<string, string>()
            : new Map(
                (
                  await tx.habit.findMany({
                    where: { userId, id: { in: habitIds } },
                    select: { id: true, name: true },
                  })
                ).map((h) => [h.id, h.name]),
              );
        return {
          today,
          timeZone,
          weekStart: context.weekStart,
          calendar: context.calendar,
          rulesVersion: INSIGHT_RULES_VERSION,
          insights: insights.map((i) =>
            i.subject.kind === 'habit'
              ? { ...i, subject: { ...i.subject, name: names.get(i.subject.id!) ?? null } }
              : i,
          ),
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  }
}
