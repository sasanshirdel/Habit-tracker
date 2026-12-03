import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  addDays,
  buildGeneratedReview,
  closedWeeks,
  dueGeneratedReviewPeriods,
  GENERATED_REVIEW_RULES_VERSION,
  generatedReviewPeriod,
  INSIGHT_WINDOW_WEEKS,
  localDateAt,
  zonedInstant,
} from '@habit/habit-engine';
import {
  GENERATED_REVIEW_KINDS,
  GENERATED_REVIEW_LIMITS,
  type GeneratedReview,
  type GeneratedReviewKind,
  type GeneratedReviewList,
  type GeneratedReviewPayload,
  type GeneratedReviewStatus,
} from '@habit/shared-types';
import type { GeneratedReviewListQuery } from '@habit/shared-validation';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { loadAnalyticsInput } from '../analytics/index.js';
import { NotificationService } from '../notifications/index.js';
import { fromDbDate, readScheduleContext, toDbDate } from '../habits/index.js';

/**
 * Generation policy (ADR-0060): a period is due at local 00:30 on the day after it ends; the job
 * catches up at most `catchUp[kind]` periods; rows beyond `keep[kind]` per user are pruned.
 */
export const GENERATED_REVIEW_POLICY = {
  dueAt: '00:30',
  catchUp: { weekly: 4, monthly: 2 },
  keep: {
    weekly: GENERATED_REVIEW_LIMITS.keepWeekly,
    monthly: GENERATED_REVIEW_LIMITS.keepMonthly,
  },
  transactionTimeoutMs: 60_000,
} as const;

export class GeneratedReviewNotFoundError extends Error {
  constructor() {
    super('Generated review not found.');
    this.name = 'GeneratedReviewNotFoundError';
  }
}

type GeneratedReviewRow = Prisma.GeneratedReviewGetPayload<object>;

/**
 * Generated weekly and monthly reviews (backlog P6-06, ADR-0060): the hourly job stores each
 * closed period's rule-based review (`buildGeneratedReview`, pure) in `generated_reviews`; the
 * read API resolves names at read time. Never touches the P4-09 `reviews` table.
 */
@Injectable()
export class GeneratedReviewsService {
  private readonly logger = new Logger('GeneratedReviews');

  constructor(
    private readonly prisma: PrismaService,
    // P8-04 (ADR-0070): optional so the service also runs without the notifications module.
    @Optional() private readonly notifications?: NotificationService,
  ) {}

  /** Users (not deleted) after `cursor`, by id, for the hourly batches. */
  async userBatch(cursor: string | null, take: number): Promise<string[]> {
    const rows = await this.prisma.user.findMany({
      where: { deletedAt: null, ...(cursor === null ? {} : { id: { gt: cursor } }) },
      orderBy: { id: 'asc' },
      take,
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /**
   * Generates every due, not yet stored review of the user as of `now` (idempotent: a per-user
   * advisory lock and an upsert on (user, kind, period start)). Returns the rows written.
   */
  async generateForUser(userId: string, options: { now?: Date } = {}): Promise<number> {
    const now = options.now ?? new Date();
    /** The newest non-empty period stored now, per kind: the one a notification is raised for. */
    const ready = new Map<GeneratedReviewKind, string>();
    const stored = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`generated-reviews:${userId}`}))`;
        const user = await tx.user.findUnique({
          where: { id: userId },
          select: { createdAt: true, deletedAt: true },
        });
        if (!user || user.deletedAt !== null) return 0;
        const context = await readScheduleContext(tx, userId, now);
        const { timeZone, today } = context;
        // Today's periods count as closed only from local 00:30 of today (DST-safe instant).
        const dueToday =
          now.getTime() >= Date.parse(zonedInstant(today, GENERATED_REVIEW_POLICY.dueAt, timeZone));
        const dueDay = dueToday ? today : addDays(today, -1);
        const notBefore = localDateAt(user.createdAt, timeZone);
        let written = 0;
        for (const kind of GENERATED_REVIEW_KINDS) {
          const latest = await tx.generatedReview.findFirst({
            where: { userId, kind },
            orderBy: { periodEnd: 'desc' },
            select: { periodEnd: true },
          });
          const periods = dueGeneratedReviewPeriods(kind, dueDay, {
            weekStart: context.weekStart,
            calendar: context.calendar,
            max: GENERATED_REVIEW_POLICY.catchUp[kind],
            notBefore,
            after: latest ? fromDbDate(latest.periodEnd) : null,
          });
          if (periods.length === 0) continue;
          const first = periods[0]!;
          const last = periods.at(-1)!;
          const asOf = addDays(last.end, 1);
          const previousStart = generatedReviewPeriod(
            addDays(first.start, -1),
            kind,
            context,
          ).start;
          const insightStart = closedWeeks(
            { ...context, today: addDays(first.end, 1) },
            INSIGHT_WINDOW_WEEKS,
          )[0]!.start;
          const from = previousStart < insightStart ? previousStart : insightStart;
          const input = await loadAnalyticsInput(
            tx,
            userId,
            { ...context, today: asOf },
            { from, to: asOf },
          );
          for (const period of periods) {
            const payload = buildGeneratedReview(input, kind, period);
            const status: GeneratedReviewStatus = payload.empty ? 'empty' : 'generated';
            const data = {
              status,
              periodEnd: toDbDate(period.end),
              timeZone,
              weekStart: context.weekStart,
              calendar: context.calendar,
              rulesVersion: GENERATED_REVIEW_RULES_VERSION,
              payload: payload as unknown as Prisma.InputJsonValue,
              generatedAt: now,
            };
            await tx.generatedReview.upsert({
              where: {
                userId_kind_periodStart: { userId, kind, periodStart: toDbDate(period.start) },
              },
              create: { userId, kind, periodStart: toDbDate(period.start), ...data },
              update: {},
            });
            written += 1;
            if (status === 'generated') ready.set(kind, period.start);
          }
          await this.prune(tx, userId, kind);
        }
        return written;
      },
      { timeout: GENERATED_REVIEW_POLICY.transactionTimeoutMs },
    );
    await this.notifyReady(userId, ready, now);
    return stored;
  }

  /**
   * P8-04 (ADR-0070): one `reports` notification per kind for the newest generated period (not
   * one per caught-up period), de-duplicated per period. Best effort: a failure is logged and
   * never fails the generation.
   */
  private async notifyReady(
    userId: string,
    ready: ReadonlyMap<GeneratedReviewKind, string>,
    now: Date,
  ): Promise<void> {
    if (!this.notifications) return;
    for (const [kind, start] of ready) {
      try {
        await this.notifications.notify(
          userId,
          {
            category: 'reports',
            type: `review.${kind}_ready`,
            titleKey: `review${kind === 'weekly' ? 'Weekly' : 'Monthly'}Ready.title`,
            bodyKey: `review${kind === 'weekly' ? 'Weekly' : 'Monthly'}Ready.body`,
            link: '/reviews',
            dedupeKey: `review:${kind}:${start}`,
          },
          { now },
        );
      } catch {
        this.logger.warn({ msg: 'review notification not stored', kind });
      }
    }
  }

  /** Newest period first, optionally one kind. */
  async list(userId: string, query: GeneratedReviewListQuery): Promise<GeneratedReviewList> {
    const rows = await this.prisma.generatedReview.findMany({
      where: { userId, ...(query.kind ? { kind: query.kind } : {}) },
      orderBy: [{ periodStart: 'desc' }, { kind: 'asc' }],
      take: query.limit,
    });
    return { items: await this.withNames(this.prisma, userId, rows) };
  }

  async get(userId: string, id: string): Promise<GeneratedReview> {
    const row = await this.prisma.generatedReview.findFirst({ where: { id, userId } });
    if (!row) throw new GeneratedReviewNotFoundError();
    return (await this.withNames(this.prisma, userId, [row]))[0]!;
  }

  /** Every row of the user, oldest first (the export). */
  async exportRows(db: DatabaseTransaction, userId: string): Promise<GeneratedReview[]> {
    const rows = await db.generatedReview.findMany({
      where: { userId },
      orderBy: [{ periodStart: 'asc' }, { kind: 'asc' }],
    });
    return this.withNames(db, userId, rows);
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────

  private async prune(tx: DatabaseTransaction, userId: string, kind: GeneratedReviewKind) {
    const stale = await tx.generatedReview.findMany({
      where: { userId, kind },
      orderBy: { periodStart: 'desc' },
      skip: GENERATED_REVIEW_POLICY.keep[kind],
      select: { id: true },
    });
    if (stale.length > 0) {
      await tx.generatedReview.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
    }
  }

  /** Resolves the names of every habit, goal and task the payloads refer to (deleted → null). */
  private async withNames(
    db: DatabaseTransaction,
    userId: string,
    rows: readonly GeneratedReviewRow[],
  ): Promise<GeneratedReview[]> {
    const habitIds = new Set<string>();
    const goalIds = new Set<string>();
    const taskIds = new Set<string>();
    const payloads = rows.map((r) => r.payload as unknown as GeneratedReviewPayload);
    for (const p of payloads) {
      for (const h of [...p.achievements.habits, ...p.achievements.streaks, ...p.challenges.habits])
        habitIds.add(h.habitId);
      for (const g of [
        ...p.achievements.goalsCompleted,
        ...p.achievements.milestones,
        ...p.goals,
        ...p.challenges.offTrackGoals,
      ])
        goalIds.add(g.goalId);
      for (const id of [...p.achievements.taskIds, ...p.challenges.overdueTaskIds]) taskIds.add(id);
      for (const a of p.nextActions) {
        if (a.habitId) habitIds.add(a.habitId);
        if (a.goalId) goalIds.add(a.goalId);
      }
    }
    const [habits, goals, tasks] = await Promise.all([
      habitIds.size === 0
        ? []
        : db.habit.findMany({
            where: { userId, deletedAt: null, id: { in: [...habitIds] } },
            select: { id: true, name: true },
          }),
      goalIds.size === 0
        ? []
        : db.goal.findMany({
            where: { userId, deletedAt: null, id: { in: [...goalIds] } },
            select: { id: true, title: true },
          }),
      taskIds.size === 0
        ? []
        : db.task.findMany({
            where: { userId, deletedAt: null, id: { in: [...taskIds] } },
            select: { id: true, title: true },
          }),
    ]);
    const habitName = new Map(habits.map((h) => [h.id, h.name]));
    const goalName = new Map(goals.map((g) => [g.id, g.title]));
    const taskName = new Map(tasks.map((t) => [t.id, t.title]));
    return rows.map((row, i) => {
      const p = payloads[i]!;
      const ids = (set: Set<string>, refs: string[]) =>
        [...new Set(refs)].filter((id) => set.has(id)).sort();
      const hRefs = [
        ...p.achievements.habits.map((h) => h.habitId),
        ...p.achievements.streaks.map((h) => h.habitId),
        ...p.challenges.habits.map((h) => h.habitId),
        ...p.nextActions.flatMap((a) => (a.habitId ? [a.habitId] : [])),
      ];
      const gRefs = [
        ...p.achievements.goalsCompleted.map((g) => g.goalId),
        ...p.achievements.milestones.map((g) => g.goalId),
        ...p.goals.map((g) => g.goalId),
        ...p.challenges.offTrackGoals.map((g) => g.goalId),
        ...p.nextActions.flatMap((a) => (a.goalId ? [a.goalId] : [])),
      ];
      const tRefs = [...p.achievements.taskIds, ...p.challenges.overdueTaskIds];
      return {
        id: row.id,
        kind: row.kind as GeneratedReviewKind,
        status: row.status as GeneratedReviewStatus,
        periodStart: fromDbDate(row.periodStart),
        periodEnd: fromDbDate(row.periodEnd),
        timeZone: row.timeZone,
        weekStart: row.weekStart,
        calendar: row.calendar,
        rulesVersion: row.rulesVersion,
        generatedAt: row.generatedAt.toISOString(),
        payload: p,
        names: {
          habits: ids(habitIds, hRefs).map((id) => ({ id, name: habitName.get(id) ?? null })),
          goals: ids(goalIds, gRefs).map((id) => ({ id, name: goalName.get(id) ?? null })),
          tasks: ids(taskIds, tRefs).map((id) => ({ id, name: taskName.get(id) ?? null })),
        },
      };
    });
  }
}
