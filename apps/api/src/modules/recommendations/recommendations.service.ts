import { Injectable } from '@nestjs/common';
import {
  planRecommendationSync,
  RECOMMENDATION_STAMPS,
  transitionRecommendation,
  type RecommendationTransitionErrorCode,
} from '@habit/habit-engine';
import {
  RECOMMENDATION_STATUSES,
  type Insight,
  type Recommendation,
  type RecommendationFeedbackReason,
  type RecommendationList,
  type RecommendationOutcome,
  type RecommendationStatus,
  type RecommendationSyncResult,
  type RecommendationTimestamps,
} from '@habit/shared-types';
import type {
  RecommendationListQuery,
  RecommendationTransitionRequest,
} from '@habit/shared-validation';
import { z } from 'zod';
import { decodeCursor, paginate } from '../../common/pagination/pagination.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { InsightsService } from '../analytics/index.js';

/** Not one of the user's recommendations — missing and someone else's look the same. */
export class RecommendationNotFoundError extends Error {
  override readonly name = 'RecommendationNotFoundError';
  constructor() {
    super('recommendation not found');
  }
}

/** Why a transition was refused; the HTTP layer maps each to 409. */
export class RecommendationWriteError extends Error {
  override readonly name = 'RecommendationWriteError';
  constructor(
    readonly code: 'VERSION_CONFLICT' | 'CONFLICT',
    message: string,
    readonly details: Record<string, unknown>,
  ) {
    super(message);
  }
}

type RecommendationRow = Prisma.RecommendationGetPayload<object>;

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString());

/** The row as the API answers it; `name` is the habit's current name (habit subjects only). */
export function toRecommendation(row: RecommendationRow, name: string | null): Recommendation {
  const insight = row.insight as unknown as Insight;
  const timestamps: RecommendationTimestamps = {
    detectedAt: row.detectedAt.toISOString(),
    presentedAt: iso(row.presentedAt),
    acceptedAt: iso(row.acceptedAt),
    rejectedAt: iso(row.rejectedAt),
    experimentStartedAt: iso(row.experimentStartedAt),
    evaluatedAt: iso(row.evaluatedAt),
    archivedAt: iso(row.archivedAt),
  };
  return {
    id: row.id,
    insightId: row.insightId,
    insightKey: row.insightKey,
    type: insight.type,
    subjectKind: insight.subject.kind,
    subjectId: row.subjectId,
    status: row.status as RecommendationStatus,
    rulesVersion: row.rulesVersion,
    insight: { ...insight, subject: { ...insight.subject, name } },
    feedback:
      row.feedbackReason === null
        ? null
        : {
            reason: row.feedbackReason as RecommendationFeedbackReason,
            note: row.feedbackNote,
          },
    outcome: row.outcome as RecommendationOutcome | null,
    timestamps,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The snapshot stored with a row: the insight without the habit's name (user content). */
const snapshotOf = (insight: Insight): Prisma.InputJsonValue =>
  ({
    ...insight,
    subject: { ...insight.subject, name: null },
  }) as unknown as Prisma.InputJsonValue;

const STAMP_COLUMNS: Record<keyof RecommendationTimestamps, keyof RecommendationRow> = {
  detectedAt: 'detectedAt',
  presentedAt: 'presentedAt',
  acceptedAt: 'acceptedAt',
  rejectedAt: 'rejectedAt',
  experimentStartedAt: 'experimentStartedAt',
  evaluatedAt: 'evaluatedAt',
  archivedAt: 'archivedAt',
};

const cursorSchema = z.strictObject({ c: z.iso.datetime(), i: z.uuid() });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Serialises the writes of one user's recommendations (sync and transitions) and experiments
 * (P6-05), which move recommendations.
 */
export const lockRecommendations = (tx: DatabaseTransaction, userId: string) =>
  tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`recommendations:${userId}`}))`;

/** The current names of the habits the rows are about (deleted habits: no name). */
async function habitNames(
  db: DatabaseTransaction | PrismaService,
  userId: string,
  rows: readonly RecommendationRow[],
): Promise<Map<string, string>> {
  const ids = [
    ...new Set(
      rows.flatMap((r) => (r.subjectKind === 'habit' && r.subjectId ? [r.subjectId] : [])),
    ),
  ];
  if (ids.length === 0) return new Map();
  const habits = await db.habit.findMany({
    where: { userId, id: { in: ids } },
    select: { id: true, name: true },
  });
  return new Map(habits.map((h) => [h.id, h.name]));
}

const nameOf = (names: Map<string, string>, row: RecommendationRow) =>
  row.subjectId === null ? null : (names.get(row.subjectId) ?? null);

/**
 * Recommendations (backlog P6-04, ADR-0058): the lifecycle of the user's insights. The state
 * machine and the sync plan are the pure functions of `@habit/habit-engine`; this service reads
 * and writes the `recommendations` rows, owner-scoped everywhere.
 *
 * - `sync` (an explicit POST — GETs never write) detects insights (`InsightsService`, computed
 *   on read), then, under a per-user advisory lock, applies the plan: archives stale queue rows
 *   and rejections past the cooldown, presents queued rows into free slots and creates new rows.
 *   The partial unique index keeps one open row per insight key even if a lock were bypassed
 *   (`createMany … skipDuplicates`), so concurrent syncs are safe and a repeated sync is a no-op.
 * - `transition` locks the row, checks `expectedVersion` (409 `VERSION_CONFLICT`) and the state
 *   machine (409 `CONFLICT` `invalid_transition` / `actor_not_allowed`) and stamps the new state.
 */
@Injectable()
export class RecommendationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly insights: InsightsService,
  ) {}

  async sync(userId: string, options: { now?: Date } = {}): Promise<RecommendationSyncResult> {
    const now = options.now ?? new Date();
    const detected = await this.insights.list(userId, { now });
    return this.prisma.$transaction(async (tx) => {
      await lockRecommendations(tx, userId);
      const rows = await tx.recommendation.findMany({
        where: { userId },
        select: { id: true, insightKey: true, status: true, rejectedAt: true, archivedAt: true },
      });
      const plan = planRecommendationSync({
        insights: detected.insights,
        rows: rows.map((r) => ({ ...r, status: r.status as RecommendationStatus })),
        now,
      });
      let archived = 0;
      for (const { id, from } of plan.archive) {
        const done = await tx.recommendation.updateMany({
          where: { id, userId, status: from },
          data: { status: 'archived', archivedAt: now, version: { increment: 1 } },
        });
        archived += done.count;
      }
      let presented = 0;
      for (const { id, insight } of plan.present) {
        const done = await tx.recommendation.updateMany({
          where: { id, userId, status: 'detected' },
          data: {
            status: 'presented',
            presentedAt: now,
            insightId: insight.id,
            rulesVersion: detected.rulesVersion,
            insight: snapshotOf(insight),
            version: { increment: 1 },
          },
        });
        presented += done.count;
      }
      const created =
        plan.create.length === 0
          ? { count: 0 }
          : await tx.recommendation.createMany({
              data: plan.create.map(({ insight, present }) => ({
                userId,
                insightId: insight.id,
                insightKey: insight.key,
                type: insight.type,
                subjectKind: insight.subject.kind,
                subjectId: insight.subject.id,
                status: present ? 'presented' : 'detected',
                rulesVersion: detected.rulesVersion,
                insight: snapshotOf(insight),
                detectedAt: now,
                presentedAt: present ? now : null,
              })),
              skipDuplicates: true,
            });
      presented += plan.create.filter((c) => c.present).length;
      return {
        rulesVersion: detected.rulesVersion,
        created: created.count,
        presented,
        archived,
        suppressed: plan.suppressed,
        capped: plan.capped,
      };
    });
  }

  async list(userId: string, query: RecommendationListQuery): Promise<RecommendationList> {
    const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor, cursorSchema);
    const after: Prisma.RecommendationWhereInput =
      cursor === null
        ? {}
        : {
            OR: [
              { createdAt: { lt: new Date(cursor.c) } },
              { createdAt: new Date(cursor.c), id: { lt: cursor.i } },
            ],
          };
    const [rows, grouped, prefs] = await Promise.all([
      this.prisma.recommendation.findMany({
        where: { userId, status: { in: query.status }, ...after },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
      }),
      this.prisma.recommendation.groupBy({ by: ['status'], where: { userId }, _count: true }),
      this.prisma.userPreference.findUnique({ where: { userId }, select: { calendar: true } }),
    ]);
    const page = paginate(rows, query.limit, (last) => ({
      c: last.createdAt.toISOString(),
      i: last.id,
    }));
    const names = await habitNames(this.prisma, userId, page.data);
    const counts = Object.fromEntries(RECOMMENDATION_STATUSES.map((s) => [s, 0])) as Record<
      RecommendationStatus,
      number
    >;
    for (const g of grouped) counts[g.status as RecommendationStatus] = g._count;
    return {
      data: page.data.map((r) => toRecommendation(r, nameOf(names, r))),
      page: page.page,
      counts,
      calendar: prefs?.calendar ?? 'gregorian',
    };
  }

  async transition(
    userId: string,
    id: string,
    body: RecommendationTransitionRequest,
    options: { now?: Date } = {},
  ): Promise<Recommendation> {
    const now = options.now ?? new Date();
    if (!UUID.test(id)) throw new RecommendationNotFoundError();
    return this.prisma.$transaction(async (tx) => {
      await lockRecommendations(tx, userId);
      const row = await tx.recommendation.findFirst({ where: { id: id.toLowerCase(), userId } });
      if (!row) throw new RecommendationNotFoundError();
      if (row.version !== body.expectedVersion) {
        throw new RecommendationWriteError(
          'VERSION_CONFLICT',
          'The recommendation changed since it was read',
          { currentVersion: row.version },
        );
      }
      const from = row.status as RecommendationStatus;
      const result = transitionRecommendation(from, {
        to: body.to,
        actor: 'user',
        feedback: body.feedback ?? null,
        outcome: body.outcome ?? null,
      });
      if (!result.ok) {
        throw new RecommendationWriteError('CONFLICT', 'The move is not allowed from this state', {
          reason: result.error.code satisfies RecommendationTransitionErrorCode,
          status: from,
          allowed: result.error.allowed,
        });
      }
      const updated = await tx.recommendation.update({
        where: { id: row.id },
        data: {
          status: result.to,
          [STAMP_COLUMNS[RECOMMENDATION_STAMPS[result.to]]]: now,
          ...(result.feedback === undefined
            ? {}
            : { feedbackReason: result.feedback.reason, feedbackNote: result.feedback.note }),
          ...(result.outcome === undefined ? {} : { outcome: result.outcome }),
          version: { increment: 1 },
        },
      });
      const names = await habitNames(tx, userId, [updated]);
      return toRecommendation(updated, nameOf(names, updated));
    });
  }
}

/** Every one of the user's rows, oldest first (the data export). */
export async function exportRecommendations(
  db: DatabaseTransaction,
  userId: string,
): Promise<Recommendation[]> {
  const rows = await db.recommendation.findMany({
    where: { userId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });
  const names = await habitNames(db, userId, rows);
  return rows.map((r) => toRecommendation(r, nameOf(names, r)));
}
