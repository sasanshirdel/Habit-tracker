import { Injectable } from '@nestjs/common';
import {
  addDays,
  localDateAt,
  reviewMetrics,
  reviewPeriod,
  type ReviewPeriod,
  type ReviewTaskInput,
} from '@habit/habit-engine';
import {
  PLANNER_DEFAULT_WINDOW,
  REVIEW_METRICS_VERSION,
  type Review,
  type ReviewList,
  type ReviewMetrics,
  type ReviewPreview,
} from '@habit/shared-types';
import type {
  ReviewListQuery,
  ReviewPreviewQuery,
  ReviewSaveRequest,
} from '@habit/shared-validation';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { fromDbDate, toDbDate } from '../habits/index.js';

/** No review of this user with this id — missing and someone else's look the same. */
export class ReviewNotFoundError extends Error {
  override readonly name = 'ReviewNotFoundError';
  constructor() {
    super('review not found');
  }
}

export type ReviewWriteErrorCode = 'VERSION_CONFLICT' | 'CONFLICT';

/** Why a review write was refused; the HTTP layer maps each to an error code. */
export class ReviewWriteError extends Error {
  override readonly name = 'ReviewWriteError';
  constructor(
    readonly code: ReviewWriteErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

type ReviewRow = Prisma.ReviewGetPayload<object>;

export function toReview(row: ReviewRow, metrics: ReviewMetrics | null): Review {
  return {
    id: row.id,
    kind: row.kind,
    periodStart: fromDbDate(row.periodStart),
    periodEnd: fromDbDate(row.periodEnd),
    status: row.status,
    completedAt: row.completedAt?.toISOString() ?? null,
    answers: {
      wentWell: row.wentWell,
      wentBadly: row.wentBadly,
      lessons: row.lessons,
      nextFocus: row.nextFocus,
    },
    rating: row.rating,
    metrics: row.status === 'completed' ? (row.metrics as unknown as ReviewMetrics) : metrics,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

const versionConflict = (currentVersion: number) =>
  new ReviewWriteError('VERSION_CONFLICT', 'The review changed since it was read', {
    currentVersion,
  });

type Db = PrismaService | DatabaseTransaction;

type WeekStart = Parameters<typeof reviewPeriod>[2];

interface Settings {
  timeZone: string;
  weekStart: WeekStart;
}

/**
 * Daily and weekly reviews (backlog P4-09, ADR-0047). The metrics come from the pure engine
 * (`reviewMetrics`, `@habit/habit-engine`) over the owner's planner blocks, tasks and available
 * hours; a draft shows them live and completing freezes them into the row. Owner-scoped: another
 * user's review is indistinguishable from a missing one. Writes lock the row (`FOR UPDATE`) and
 * honour `expectedVersion`; a save is an upsert on (user, kind, period start).
 */
@Injectable()
export class ReviewsService {
  constructor(private readonly prisma: PrismaService) {}

  async preview(
    userId: string,
    query: ReviewPreviewQuery,
    options: { now?: Date } = {},
  ): Promise<ReviewPreview> {
    const settings = await this.settings(this.prisma, userId);
    const today = localDateAt(options.now ?? new Date(), settings.timeZone);
    const period = reviewPeriod(query.kind, query.date ?? today, settings.weekStart);
    const [metrics, row] = await Promise.all([
      computeMetrics(this.prisma, userId, period, today, settings),
      this.prisma.review.findUnique({
        where: {
          userId_kind_periodStart: {
            userId,
            kind: query.kind,
            periodStart: toDbDate(period.startDate),
          },
        },
      }),
    ]);
    return {
      kind: query.kind,
      periodStart: period.startDate,
      periodEnd: period.endDate,
      today,
      timeZone: settings.timeZone,
      metrics,
      review: row ? toReview(row, metrics) : null,
    };
  }

  async list(userId: string, query: ReviewListQuery): Promise<ReviewList> {
    const rows = await this.prisma.review.findMany({
      where: {
        userId,
        ...(query.kind ? { kind: query.kind } : {}),
        ...(query.before ? { periodStart: { lt: toDbDate(query.before) } } : {}),
      },
      orderBy: [{ periodStart: 'desc' }, { kind: 'asc' }],
      take: query.limit + 1,
    });
    // Never split one period start across pages (a day can hold a daily and a weekly review).
    let page = rows.slice(0, query.limit);
    let nextBefore: string | null = null;
    if (rows.length > query.limit) {
      const last = fromDbDate(page[page.length - 1]!.periodStart);
      const next = fromDbDate(rows[query.limit]!.periodStart);
      if (last === next) {
        const trimmed = page.filter((r) => fromDbDate(r.periodStart) !== last);
        if (trimmed.length > 0) page = trimmed;
      }
      nextBefore = fromDbDate(page[page.length - 1]!.periodStart);
    }
    return { items: page.map((row) => toReview(row, null)), nextBefore };
  }

  async get(userId: string, id: string, options: { now?: Date } = {}): Promise<Review> {
    const row = await this.prisma.review.findFirst({ where: { id: id.toLowerCase(), userId } });
    if (!row) throw new ReviewNotFoundError();
    if (row.status === 'completed') return toReview(row, null);
    const settings = await this.settings(this.prisma, userId);
    const today = localDateAt(options.now ?? new Date(), settings.timeZone);
    const period = reviewPeriod(row.kind, fromDbDate(row.periodStart), settings.weekStart);
    return toReview(row, await computeMetrics(this.prisma, userId, period, today, settings));
  }

  async save(
    userId: string,
    request: ReviewSaveRequest,
    options: { now?: Date } = {},
  ): Promise<{ review: Review; created: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      const settings = await this.settings(tx, userId);
      const today = localDateAt(options.now ?? new Date(), settings.timeZone);
      const period = reviewPeriod(request.kind, request.date, settings.weekStart);
      if (period.startDate > today) {
        throw new ReviewWriteError('CONFLICT', 'That period has not started yet', {
          reason: 'period_not_started',
        });
      }
      // Serialises the first save of a period (two tabs autosaving at once).
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`review:${userId}:${request.kind}:${period.startDate}`}))`;
      const existing = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM reviews
        WHERE user_id = ${userId}::uuid AND kind = ${request.kind}::review_kind
          AND period_start = ${period.startDate}::date
        FOR UPDATE`;
      const answers = {
        ...(request.wentWell !== undefined ? { wentWell: request.wentWell } : {}),
        ...(request.wentBadly !== undefined ? { wentBadly: request.wentBadly } : {}),
        ...(request.lessons !== undefined ? { lessons: request.lessons } : {}),
        ...(request.nextFocus !== undefined ? { nextFocus: request.nextFocus } : {}),
        ...(request.rating !== undefined ? { rating: request.rating } : {}),
      };
      let row: ReviewRow;
      let created = false;
      if (!existing[0]) {
        if (request.expectedVersion !== undefined) {
          // The client believed a review existed; it was deleted meanwhile.
          throw new ReviewNotFoundError();
        }
        row = await tx.review.create({
          data: {
            userId,
            kind: request.kind,
            periodStart: toDbDate(period.startDate),
            periodEnd: toDbDate(period.endDate),
            ...answers,
          },
        });
        created = true;
      } else {
        const current = await tx.review.findUniqueOrThrow({ where: { id: existing[0].id } });
        const changed = (Object.keys(answers) as (keyof typeof answers)[]).some(
          (key) => answers[key] !== current[key],
        );
        if (!changed) {
          row = current;
        } else {
          if (
            request.expectedVersion !== undefined &&
            request.expectedVersion !== current.version
          ) {
            throw versionConflict(current.version);
          }
          row = await tx.review.update({
            where: { id: current.id },
            data: { ...answers, version: { increment: 1 } },
          });
        }
      }
      const metrics =
        row.status === 'completed'
          ? null
          : await computeMetrics(tx, userId, period, today, settings);
      return { review: toReview(row, metrics), created };
    });
  }

  async complete(
    userId: string,
    id: string,
    expectedVersion: number | undefined,
    options: { now?: Date } = {},
  ): Promise<Review> {
    return this.prisma.$transaction(async (tx) => {
      const row = await lockReview(tx, userId, id);
      if (row.status === 'completed') return toReview(row, null);
      if (expectedVersion !== undefined && expectedVersion !== row.version) {
        throw versionConflict(row.version);
      }
      const now = options.now ?? new Date();
      const settings = await this.settings(tx, userId);
      const today = localDateAt(now, settings.timeZone);
      const period = reviewPeriod(row.kind, fromDbDate(row.periodStart), settings.weekStart);
      // The stored period wins (the week start may have changed since the draft was made).
      const stored: ReviewPeriod = {
        ...period,
        startDate: fromDbDate(row.periodStart),
        endDate: fromDbDate(row.periodEnd),
        dates: Array.from({ length: row.kind === 'weekly' ? 7 : 1 }, (_, i) =>
          addDays(fromDbDate(row.periodStart), i),
        ),
      };
      const metrics = await computeMetrics(tx, userId, stored, today, settings);
      const updated = await tx.review.update({
        where: { id: row.id },
        data: {
          status: 'completed',
          completedAt: now,
          metrics: metrics as unknown as Prisma.InputJsonValue,
          version: { increment: 1 },
        },
      });
      return toReview(updated, null);
    });
  }

  async remove(userId: string, id: string, expectedVersion?: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const row = await lockReview(tx, userId, id);
      if (expectedVersion !== undefined && expectedVersion !== row.version) {
        throw versionConflict(row.version);
      }
      await tx.review.delete({ where: { id: row.id } });
    });
  }

  private async settings(db: Db, userId: string): Promise<Settings> {
    const prefs = await db.userPreference.findUnique({
      where: { userId },
      select: { timezone: true, weekStart: true },
    });
    return { timeZone: prefs?.timezone ?? 'UTC', weekStart: prefs?.weekStart ?? 'monday' };
  }
}

/** Locks one of the user's reviews (`FOR UPDATE`). */
async function lockReview(tx: DatabaseTransaction, userId: string, id: string): Promise<ReviewRow> {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM reviews
    WHERE id = ${id}::uuid AND user_id = ${userId}::uuid
    FOR UPDATE`;
  if (!locked[0]) throw new ReviewNotFoundError();
  return tx.review.findUniqueOrThrow({ where: { id: locked[0].id } });
}

const DAY_MS = 86_400_000;

/**
 * Loads what the engine needs for a period and answers its metrics (ADR-0047 §2): the period's
 * blocks, the owner's available hours, and the tasks that can change the answer — every task a
 * block links, top-level tasks completed near the period (filtered to the period by the local
 * date of `completedAt` in the profile time zone), and open top-level tasks with a due date before
 * the reference date. Deleted tasks are left out; an archived task keeps its completion but is
 * never overdue.
 */
async function computeMetrics(
  db: Db,
  userId: string,
  period: ReviewPeriod,
  today: string,
  settings: Settings,
): Promise<ReviewMetrics> {
  const reference = addDays(period.endDate, 1) < today ? addDays(period.endDate, 1) : today;
  // Any zone is within ±14 h of UTC: a day either side covers the local dates of the period.
  const from = new Date(Date.parse(`${period.startDate}T00:00:00Z`) - DAY_MS);
  const to = new Date(Date.parse(`${period.endDate}T00:00:00Z`) + 2 * DAY_MS);
  const [blocks, hours] = await Promise.all([
    db.plannerBlock.findMany({
      where: {
        userId,
        date: { gte: toDbDate(period.startDate), lte: toDbDate(period.endDate) },
      },
      orderBy: [{ date: 'asc' }, { startMinute: 'asc' }, { id: 'asc' }],
    }),
    db.plannerAvailability.findMany({ where: { userId } }),
  ]);
  const linked = [...new Set(blocks.map((b) => b.taskId).filter((id): id is string => !!id))];
  const tasks = await db.task.findMany({
    where: {
      userId,
      deletedAt: null,
      OR: [
        ...(linked.length > 0 ? [{ id: { in: linked } }] : []),
        { parentId: null, status: 'completed', completedAt: { gte: from, lt: to } },
        {
          parentId: null,
          archivedAt: null,
          status: { in: ['todo', 'in_progress'] },
          dueDate: { lt: toDbDate(reference) },
        },
      ],
    },
    select: {
      id: true,
      status: true,
      completedAt: true,
      dueDate: true,
      estimatedMinutes: true,
      actualMinutes: true,
      archivedAt: true,
    },
  });
  const availability: Record<number, { startMinute: number; endMinute: number } | null> = {};
  for (let weekday = 1; weekday <= 7; weekday += 1) {
    if (hours.length === 0) {
      availability[weekday] = { ...PLANNER_DEFAULT_WINDOW };
      continue;
    }
    const row = hours.find((h) => h.weekday === weekday);
    availability[weekday] =
      row && row.startMinute !== null && row.endMinute !== null
        ? { startMinute: row.startMinute, endMinute: row.endMinute }
        : null;
  }
  const taskInputs: ReviewTaskInput[] = tasks.map((t) => ({
    id: t.id,
    status: t.status,
    completedOn:
      t.status === 'completed' && t.completedAt
        ? localDateAt(t.completedAt, settings.timeZone)
        : null,
    dueDate: t.archivedAt === null && t.dueDate ? fromDbDate(t.dueDate) : null,
    estimatedMinutes: t.estimatedMinutes,
    actualMinutes: t.actualMinutes,
  }));
  const metrics = reviewMetrics({
    period,
    today,
    availability,
    tasks: taskInputs,
    blocks: blocks.map((b) => ({
      id: b.id,
      date: fromDbDate(b.date),
      startMinute: b.startMinute,
      endMinute: b.endMinute,
      bufferBeforeMinutes: b.bufferBeforeMinutes,
      bufferAfterMinutes: b.bufferAfterMinutes,
      kind: b.kind,
      taskId: b.taskId,
    })),
  });
  return { metricsVersion: REVIEW_METRICS_VERSION, ...metrics };
}
