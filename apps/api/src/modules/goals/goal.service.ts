import { Injectable } from '@nestjs/common';
import { localDateAt } from '@habit/habit-engine';
import {
  GOAL_DELETED_RESTORE_DAYS,
  GOAL_LIST_MAX,
  type Goal,
  type GoalList,
} from '@habit/shared-types';
import {
  goalRuleIssues,
  type GoalCreateRequest,
  type GoalListQuery,
  type GoalUpdateRequest,
} from '@habit/shared-validation';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { Prisma, type Goal as GoalRow } from '../../generated/prisma/client.js';
import { enforceActiveLimitIn } from '../billing/index.js';
import { toDbDate } from '../habits/index.js';
import { toGoal } from './goal-mappers.js';
import { applyStatus } from './goal-rules.js';

/** No goal of this user with this id (missing, deleted, or someone else's — indistinguishable). */
export class GoalNotFoundError extends Error {
  override readonly name = 'GoalNotFoundError';
  constructor() {
    super('Goal not found');
  }
}

/** `categoryId` is not one of the user's categories. */
export class GoalCategoryNotFoundError extends Error {
  override readonly name = 'GoalCategoryNotFoundError';
  constructor() {
    super('Category not found');
  }
}

/** Why a goal write was refused; the HTTP layer maps each to an error code. */
export type GoalWriteErrorCode =
  /** `expectedVersion` is not the stored version (and the write would change something). */
  | 'VERSION_CONFLICT'
  /** The goal is archived: restore it first. */
  | 'GOAL_ARCHIVED'
  /** Input only the stored goal can reject (field-level, `details.issues`). */
  | 'INVALID_INPUT'
  /** A cap was reached (`details.reason`: `milestone_limit` or `progress_limit`; P4-02). */
  | 'CONFLICT'
  /** A milestone order that does not list exactly the current milestones (P4-02). */
  | 'ORDER_MISMATCH'
  /** A progress date after the user's today (profile time zone; P4-02). */
  | 'DATE_IN_FUTURE'
  /** Progress entries need a goal with a target amount (P4-02). */
  | 'GOAL_NOT_MEASURABLE'
  /** The entry to correct or void was already replaced, or is a void (P4-02). */
  | 'PROGRESS_ENTRY_REPLACED';

export class GoalWriteError extends Error {
  override readonly name = 'GoalWriteError';
  constructor(
    readonly code: GoalWriteErrorCode,
    message: string,
    /** Safe, structured details (versions, field paths — never user text). */
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOREIGN_KEY_VIOLATION = 'P2003';
const DAY_MS = 86_400_000;
export const GOAL_DELETED_RESTORE_MS = GOAL_DELETED_RESTORE_DAYS * DAY_MS;

export function versionConflict(currentVersion: number): GoalWriteError {
  return new GoalWriteError('VERSION_CONFLICT', 'The goal changed since it was read', {
    currentVersion,
  });
}

function isForeignKeyViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === FOREIGN_KEY_VIOLATION
  );
}

/** The user's today in their profile time zone (UTC without preferences). */
export async function todayOf(tx: DatabaseTransaction, userId: string, now: Date): Promise<string> {
  const prefs = await tx.userPreference.findUnique({
    where: { userId },
    select: { timezone: true },
  });
  return localDateAt(now, prefs?.timezone ?? 'UTC');
}

async function assertCategory(
  tx: DatabaseTransaction,
  userId: string,
  categoryId: string | null,
): Promise<void> {
  if (categoryId === null) return;
  const found = await tx.habitCategory.count({ where: { id: categoryId.toLowerCase(), userId } });
  if (found === 0) throw new GoalCategoryNotFoundError();
}

/** Locks one of the user's goals (`FOR UPDATE`) and returns it, or `null`. */
export async function lockGoalRow(
  tx: DatabaseTransaction,
  userId: string,
  goalId: string,
  options: { deleted?: 'exclude' | 'include' } = {},
): Promise<GoalRow | null> {
  const locked = await tx.$queryRaw<{ id: string; deleted: boolean }[]>`
    SELECT id, deleted_at IS NOT NULL AS deleted FROM goals
    WHERE id = ${goalId}::uuid AND user_id = ${userId}::uuid
    FOR UPDATE`;
  const hit = locked[0];
  if (!hit || (hit.deleted && options.deleted !== 'include')) return null;
  return tx.goal.findUniqueOrThrow({ where: { id: hit.id } });
}

const PRIORITY_DESC = [
  { priority: 'desc' as const },
  { targetDate: { sort: 'asc' as const, nulls: 'last' as const } },
  { createdAt: 'desc' as const },
  { id: 'asc' as const },
];
const TARGET_DATE_ASC = [
  { targetDate: { sort: 'asc' as const, nulls: 'last' as const } },
  { priority: 'desc' as const },
  { createdAt: 'desc' as const },
  { id: 'asc' as const },
];
const CREATED_DESC = [{ createdAt: 'desc' as const }, { id: 'desc' as const }];

/**
 * Goals (backlog P4-01, ADR-0039): create, list (filters and sorts), read, edit (status
 * included), archive / restore, soft delete / undelete within {@link GOAL_DELETED_RESTORE_DAYS}
 * days (the daily purge erases older ones). Owner-scoped: another user's goal is
 * indistinguishable from a missing one. Every write locks the goal row (`FOR UPDATE`); an optional
 * `expectedVersion` refuses a write after a concurrent one with `VERSION_CONFLICT`, except a write
 * that changes nothing, which answers the current goal. Archived goals are read-only
 * (`GOAL_ARCHIVED`) until restored; they can still be deleted.
 */
@Injectable()
export class GoalService {
  constructor(private readonly prisma: PrismaService) {}

  async list(
    userId: string,
    query: GoalListQuery,
    options: { now?: Date } = {},
  ): Promise<GoalList> {
    const now = options.now ?? new Date();
    const stateWhere: Prisma.GoalWhereInput =
      query.state === 'active'
        ? { archivedAt: null, deletedAt: null }
        : query.state === 'archived'
          ? { archivedAt: { not: null }, deletedAt: null }
          : { deletedAt: { gte: new Date(now.getTime() - GOAL_DELETED_RESTORE_MS) } };
    const rows = await this.prisma.goal.findMany({
      where: {
        userId,
        ...stateWhere,
        ...(query.status === undefined ? {} : { status: query.status }),
        ...(query.type === undefined ? {} : { type: query.type }),
        ...(query.categoryId === undefined
          ? {}
          : { categoryId: query.categoryId === 'none' ? null : query.categoryId.toLowerCase() }),
      },
      orderBy:
        query.sort === 'priority'
          ? PRIORITY_DESC
          : query.sort === 'target_date'
            ? TARGET_DATE_ASC
            : CREATED_DESC,
      take: GOAL_LIST_MAX + 1,
    });
    return {
      data: rows.slice(0, GOAL_LIST_MAX).map(toGoal),
      truncated: rows.length > GOAL_LIST_MAX,
    };
  }

  /** One of the user's goals (archived included, deleted not). */
  async get(userId: string, goalId: string): Promise<Goal> {
    if (!UUID.test(goalId)) throw new GoalNotFoundError();
    const row = await this.prisma.goal.findFirst({
      where: { id: goalId.toLowerCase(), userId, deletedAt: null },
    });
    if (!row) throw new GoalNotFoundError();
    return toGoal(row);
  }

  /** Creates a private goal; `startDate` defaults to the user's today. */
  async create(
    userId: string,
    request: GoalCreateRequest,
    options: { now?: Date } = {},
  ): Promise<Goal> {
    const now = options.now ?? new Date();
    try {
      return await this.prisma.$transaction(async (tx) => {
        const startDate = request.startDate ?? (await todayOf(tx, userId, now));
        if (request.targetDate !== null && request.targetDate < startDate) {
          throw invalidInput('targetDate', 'Must not be before the start date');
        }
        await assertCategory(tx, userId, request.categoryId);
        // P9-02 (ADR-0075): a new active goal counts against the plan limit.
        if (countsAsActive(request.status)) {
          await enforceActiveLimitIn(tx, userId, 'goals.active.max', now);
        }
        const row = await tx.goal.create({
          data: {
            userId,
            categoryId: request.categoryId?.toLowerCase() ?? null,
            type: request.type,
            customType: request.customType,
            title: request.title,
            description: request.description,
            successCriteria: request.successCriteria,
            targetValue: request.targetValue,
            targetUnit: request.targetUnit,
            startDate: toDbDate(startDate),
            targetDate: request.targetDate === null ? null : toDbDate(request.targetDate),
            priority: request.priority,
            status: request.status,
            completedAt: request.status === 'completed' ? now : null,
          },
        });
        return toGoal(row);
      });
    } catch (error) {
      // The category was deleted concurrently.
      if (isForeignKeyViolation(error)) throw new GoalCategoryNotFoundError();
      throw error;
    }
  }

  /** Edits a goal; an edit that changes nothing answers the goal as is. */
  async update(
    userId: string,
    goalId: string,
    request: GoalUpdateRequest,
    options: { now?: Date } = {},
  ): Promise<Goal> {
    if (!UUID.test(goalId)) throw new GoalNotFoundError();
    const now = options.now ?? new Date();
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await lockGoalRow(tx, userId, goalId);
        if (!row) throw new GoalNotFoundError();
        const current = toGoal(row);
        const merged = {
          title: request.title ?? current.title,
          description:
            request.description === undefined ? current.description : request.description,
          type: request.type ?? current.type,
          customType:
            request.customType !== undefined
              ? request.customType
              : request.type !== undefined && request.type !== 'custom'
                ? null // leaving `custom` drops its label unless one is sent
                : current.customType,
          successCriteria:
            request.successCriteria === undefined
              ? current.successCriteria
              : request.successCriteria,
          targetValue:
            request.targetValue === undefined ? current.targetValue : request.targetValue,
          targetUnit:
            request.targetUnit !== undefined
              ? request.targetUnit
              : request.targetValue === null
                ? null // clearing the amount clears its unit
                : current.targetUnit,
          categoryId:
            request.categoryId === undefined
              ? current.categoryId
              : (request.categoryId?.toLowerCase() ?? null),
          startDate: request.startDate ?? current.startDate,
          targetDate: request.targetDate === undefined ? current.targetDate : request.targetDate,
          priority: request.priority ?? current.priority,
          status: request.status ?? current.status,
        };
        const changed = (Object.keys(merged) as (keyof typeof merged)[]).filter(
          (key) => merged[key] !== current[key],
        );
        if (changed.length === 0) return current;
        if (row.archivedAt !== null) {
          throw new GoalWriteError('GOAL_ARCHIVED', 'The goal is archived; restore it first');
        }
        if (request.expectedVersion !== undefined && request.expectedVersion !== row.version) {
          throw versionConflict(row.version);
        }
        const issues = goalRuleIssues(merged);
        if (issues.length > 0) {
          throw new GoalWriteError('INVALID_INPUT', 'The goal would break its rules', {
            issues: issues.map((issue) => ({
              field: `body.${issue.path[0]}`,
              code: 'custom',
              message: issue.message,
            })),
          });
        }
        if (changed.includes('categoryId')) await assertCategory(tx, userId, merged.categoryId);
        const status = applyStatus(row, merged.status, now);
        // P9-02 (ADR-0075): reopening a completed or abandoned goal makes it active again.
        if (!countsAsActive(row.status) && countsAsActive(status.status)) {
          await enforceActiveLimitIn(tx, userId, 'goals.active.max', now);
        }
        const updated = await tx.goal.update({
          where: { id: row.id },
          data: {
            title: merged.title,
            description: merged.description,
            type: merged.type,
            customType: merged.customType,
            successCriteria: merged.successCriteria,
            targetValue: merged.targetValue,
            targetUnit: merged.targetUnit,
            categoryId: merged.categoryId,
            startDate: toDbDate(merged.startDate),
            targetDate: merged.targetDate === null ? null : toDbDate(merged.targetDate),
            priority: merged.priority,
            status: status.status,
            completedAt: status.completedAt,
            version: { increment: 1 },
          },
        });
        return toGoal(updated);
      });
    } catch (error) {
      if (isForeignKeyViolation(error)) throw new GoalCategoryNotFoundError();
      throw error;
    }
  }

  /** Archives a goal (read-only, out of the active list); archiving it again is a no-op. */
  archive(userId: string, goalId: string, expectedVersion?: number, options: { now?: Date } = {}) {
    const now = options.now ?? new Date();
    return this.changeState(userId, goalId, expectedVersion, (row) =>
      row.archivedAt === null ? { archivedAt: now } : null,
    );
  }

  /** Restores an archived goal; restoring an active one is a no-op. */
  restore(userId: string, goalId: string, expectedVersion?: number) {
    return this.changeState(
      userId,
      goalId,
      expectedVersion,
      (row) => (row.archivedAt === null ? null : { archivedAt: null }),
      // P9-02 (ADR-0075): restoring an open goal adds an active goal.
      { limit: (row) => countsAsActive(row.status) },
    );
  }

  /**
   * Soft-deletes a goal: hidden everywhere (404) but the deleted list and the export, restorable
   * for {@link GOAL_DELETED_RESTORE_DAYS} days. Deleting it again inside the window is a no-op.
   */
  async delete(
    userId: string,
    goalId: string,
    expectedVersion?: number,
    options: { now?: Date } = {},
  ): Promise<void> {
    const now = options.now ?? new Date();
    await this.changeState(
      userId,
      goalId,
      expectedVersion,
      (row) => (row.deletedAt === null ? { deletedAt: now } : null),
      { deleted: 'include', now },
    );
  }

  /** Brings a deleted goal back (inside the window) as it was, archived or active. */
  undelete(
    userId: string,
    goalId: string,
    expectedVersion?: number,
    options: { now?: Date } = {},
  ): Promise<Goal> {
    const now = options.now ?? new Date();
    return this.changeState(
      userId,
      goalId,
      expectedVersion,
      (row) => (row.deletedAt === null ? null : { deletedAt: null }),
      { deleted: 'include', now },
    );
  }

  private async changeState(
    userId: string,
    goalId: string,
    expectedVersion: number | undefined,
    change: (row: GoalRow) => Prisma.GoalUpdateInput | null,
    options: { deleted?: 'include'; now?: Date; limit?: (row: GoalRow) => boolean } = {},
  ): Promise<Goal> {
    if (!UUID.test(goalId)) throw new GoalNotFoundError();
    const now = options.now ?? new Date();
    return this.prisma.$transaction(async (tx) => {
      const row = await lockGoalRow(tx, userId, goalId, { deleted: options.deleted ?? 'exclude' });
      if (
        !row ||
        (row.deletedAt !== null &&
          row.deletedAt.getTime() < now.getTime() - GOAL_DELETED_RESTORE_MS)
      ) {
        throw new GoalNotFoundError();
      }
      const data = change(row);
      if (data === null) return toGoal(row);
      if (expectedVersion !== undefined && expectedVersion !== row.version) {
        throw versionConflict(row.version);
      }
      if (options.limit?.(row) === true) {
        await enforceActiveLimitIn(tx, userId, 'goals.active.max', now);
      }
      const updated = await tx.goal.update({
        where: { id: row.id },
        data: { ...data, version: { increment: 1 } },
      });
      return toGoal(updated);
    });
  }
}

/** Whether a goal with this status counts as active for `goals.active.max` (same as `GET /account/plan`). */
function countsAsActive(status: string): boolean {
  return status !== 'completed' && status !== 'abandoned';
}

function invalidInput(field: string, message: string): GoalWriteError {
  return new GoalWriteError('INVALID_INPUT', message, {
    issues: [{ field: `body.${field}`, code: 'custom', message }],
  });
}
