import { Injectable } from '@nestjs/common';
import {
  GOAL_MILESTONE_MAX,
  GOAL_PROGRESS_ENTRY_MAX,
  type GoalMilestone,
  type GoalProgress,
  type GoalProgressEntry,
} from '@habit/shared-types';
import type {
  GoalMilestoneCreateRequest,
  GoalMilestoneOrderRequest,
  GoalMilestoneUpdateRequest,
  GoalProgressEntryCreateRequest,
} from '@habit/shared-validation';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type {
  Goal as GoalRow,
  GoalMilestone as MilestoneRow,
  GoalProgressEntry as EntryRow,
} from '../../generated/prisma/client.js';
import { fromDbDate, toDbDate } from '../habits/index.js';
import {
  GoalNotFoundError,
  GoalWriteError,
  UUID,
  lockGoalRow,
  todayOf,
  versionConflict,
} from './goal.service.js';
import {
  milestoneAmountReached,
  progressSeries,
  replacedEntryIds,
  summarizeProgress,
  type ProgressEntryFact,
} from './goal-progress.js';

/** A milestone or progress entry of the goal that does not exist (or is another goal's). */
export class GoalChildNotFoundError extends Error {
  override readonly name = 'GoalChildNotFoundError';
  constructor(readonly what: 'milestone' | 'progress_entry') {
    super(`${what} not found`);
  }
}

/** `details.reason` of a goal `CONFLICT`. */
export type GoalConflictReason = 'milestone_limit' | 'progress_limit';

type Work = () => Promise<void>;

function limitReached(reason: GoalConflictReason, message: string, limit: number): GoalWriteError {
  return new GoalWriteError('CONFLICT', message, { reason, limit });
}

const MILESTONE_ORDER = [
  { position: 'asc' as const },
  { createdAt: 'asc' as const },
  { id: 'asc' as const },
];

function entryFact(row: EntryRow): ProgressEntryFact {
  return {
    id: row.id,
    kind: row.kind,
    amount: row.amount === null ? null : row.amount.toNumber(),
    date: fromDbDate(row.entryDate),
    replacesId: row.replacesId,
  };
}

/** The goal's milestones, history and summary, read in the given transaction. */
async function readProgress(tx: DatabaseTransaction, goal: GoalRow): Promise<GoalProgress> {
  const [milestoneRows, entryRows] = await Promise.all([
    tx.goalMilestone.findMany({ where: { goalId: goal.id }, orderBy: MILESTONE_ORDER }),
    tx.goalProgressEntry.findMany({
      where: { goalId: goal.id },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    }),
  ]);
  const facts = entryRows.map(entryFact);
  const summary = summarizeProgress(
    {
      targetValue: goal.targetValue === null ? null : goal.targetValue.toNumber(),
      targetUnit: goal.targetUnit,
    },
    facts,
    milestoneRows,
  );
  const replacedBy = new Map<string, string>();
  for (const row of entryRows) if (row.replacesId !== null) replacedBy.set(row.replacesId, row.id);
  const replaced = replacedEntryIds(facts);
  const entries: GoalProgressEntry[] = entryRows.map((row, i) => ({
    id: row.id,
    kind: row.kind,
    amount: facts[i]!.amount,
    date: facts[i]!.date,
    note: row.note,
    replacesId: row.replacesId,
    replacedById: replacedBy.get(row.id) ?? null,
    counts: row.kind !== 'void' && !replaced.has(row.id),
    createdAt: row.createdAt.toISOString(),
  }));
  const milestones: GoalMilestone[] = milestoneRows.map((row) => {
    const targetAmount = row.targetAmount === null ? null : row.targetAmount.toNumber();
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      targetDate: row.targetDate === null ? null : fromDbDate(row.targetDate),
      targetAmount,
      done: row.done,
      completedAt: row.completedAt?.toISOString() ?? null,
      position: row.position,
      amountReached:
        summary.measure === 'amount' ? milestoneAmountReached(summary.current, targetAmount) : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });
  return {
    goalId: goal.id,
    goalVersion: goal.version,
    summary,
    milestones,
    entries,
    series: summary.measure === 'amount' ? progressSeries(facts) : [],
  };
}

async function findMilestone(
  tx: DatabaseTransaction,
  goal: GoalRow,
  milestoneId: string,
): Promise<MilestoneRow> {
  const row = UUID.test(milestoneId)
    ? await tx.goalMilestone.findFirst({
        where: { id: milestoneId.toLowerCase(), goalId: goal.id },
      })
    : null;
  if (!row) throw new GoalChildNotFoundError('milestone');
  return row;
}

function sameDate(a: Date | null, b: string | null): boolean {
  return (a === null ? null : fromDbDate(a)) === b;
}

function sameAmount(a: { toNumber(): number } | null, b: number | null): boolean {
  return (a === null ? null : a.toNumber()) === b;
}

/**
 * Milestones and progress history of goals (backlog P4-02, ADR-0041). Owner-scoped through the
 * goal: another user's goal, a deleted goal and a missing one all answer `GoalNotFoundError`, so a
 * deleted goal hides its milestones and history. Every write locks the goal row, refuses an
 * archived goal (`GOAL_ARCHIVED`), honours an optional `expectedVersion` (the goal's version; a
 * write that changes nothing never conflicts) and bumps the goal's version. Progress entries are
 * append-only: a correction or void is a new entry that replaces an earlier one.
 */
@Injectable()
export class GoalProgressService {
  constructor(private readonly prisma: PrismaService) {}

  /** The goal's milestones, history (newest first), summary and cumulative series. */
  async get(userId: string, goalId: string): Promise<GoalProgress> {
    if (!UUID.test(goalId)) throw new GoalNotFoundError();
    return this.prisma.$transaction(async (tx) => {
      const goal = await tx.goal.findFirst({
        where: { id: goalId.toLowerCase(), userId, deletedAt: null },
      });
      if (!goal) throw new GoalNotFoundError();
      return readProgress(tx, goal);
    });
  }

  /** Appends a milestone (at most {@link GOAL_MILESTONE_MAX} per goal). */
  addMilestone(
    userId: string,
    goalId: string,
    request: GoalMilestoneCreateRequest,
  ): Promise<GoalProgress> {
    return this.write(userId, goalId, request.expectedVersion, async (tx, goal) => {
      const stats = await tx.goalMilestone.aggregate({
        where: { goalId: goal.id },
        _count: { _all: true },
        _max: { position: true },
      });
      if (stats._count._all >= GOAL_MILESTONE_MAX) {
        throw limitReached(
          'milestone_limit',
          `A goal holds at most ${GOAL_MILESTONE_MAX} milestones.`,
          GOAL_MILESTONE_MAX,
        );
      }
      return async () => {
        await tx.goalMilestone.create({
          data: {
            goalId: goal.id,
            userId,
            title: request.title,
            description: request.description,
            targetDate: request.targetDate === null ? null : toDbDate(request.targetDate),
            targetAmount: request.targetAmount,
            position: (stats._max.position ?? -1) + 1,
          },
        });
      };
    });
  }

  /** Edits and/or ticks a milestone; `completedAt` follows `done`. */
  updateMilestone(
    userId: string,
    goalId: string,
    milestoneId: string,
    request: GoalMilestoneUpdateRequest,
    options: { now?: Date } = {},
  ): Promise<GoalProgress> {
    const now = options.now ?? new Date();
    return this.write(userId, goalId, request.expectedVersion, async (tx, goal) => {
      const row = await findMilestone(tx, goal, milestoneId);
      const next = {
        title: request.title ?? row.title,
        description: request.description === undefined ? row.description : request.description,
        targetDate:
          request.targetDate === undefined
            ? row.targetDate === null
              ? null
              : fromDbDate(row.targetDate)
            : request.targetDate,
        targetAmount:
          request.targetAmount === undefined
            ? row.targetAmount === null
              ? null
              : row.targetAmount.toNumber()
            : request.targetAmount,
        done: request.done ?? row.done,
      };
      if (
        next.title === row.title &&
        next.description === row.description &&
        sameDate(row.targetDate, next.targetDate) &&
        sameAmount(row.targetAmount, next.targetAmount) &&
        next.done === row.done
      ) {
        return null;
      }
      return async () => {
        await tx.goalMilestone.update({
          where: { id: row.id },
          data: {
            title: next.title,
            description: next.description,
            targetDate: next.targetDate === null ? null : toDbDate(next.targetDate),
            targetAmount: next.targetAmount,
            done: next.done,
            completedAt: next.done ? (row.done ? row.completedAt : now) : null,
          },
        });
      };
    });
  }

  /** Removes a milestone for good (milestones are plans, not history). */
  deleteMilestone(
    userId: string,
    goalId: string,
    milestoneId: string,
    expectedVersion?: number,
  ): Promise<GoalProgress> {
    return this.write(userId, goalId, expectedVersion, async (tx, goal) => {
      const row = await findMilestone(tx, goal, milestoneId);
      return async () => {
        await tx.goalMilestone.delete({ where: { id: row.id } });
        const rest = await tx.goalMilestone.findMany({
          where: { goalId: goal.id },
          orderBy: MILESTONE_ORDER,
          select: { id: true, position: true },
        });
        for (const [position, m] of rest.entries()) {
          if (m.position !== position) {
            await tx.goalMilestone.update({ where: { id: m.id }, data: { position } });
          }
        }
      };
    });
  }

  /** Puts the milestones in the given order; it must list every current milestone exactly once. */
  reorderMilestones(
    userId: string,
    goalId: string,
    request: GoalMilestoneOrderRequest,
  ): Promise<GoalProgress> {
    return this.write(userId, goalId, request.expectedVersion, async (tx, goal) => {
      const rows = await tx.goalMilestone.findMany({
        where: { goalId: goal.id },
        orderBy: MILESTONE_ORDER,
        select: { id: true, position: true },
      });
      const wanted = request.milestoneIds.map((id) => id.toLowerCase());
      const current = rows.map((r) => r.id);
      if (wanted.length !== current.length || wanted.some((id) => !current.includes(id))) {
        throw new GoalWriteError(
          'ORDER_MISMATCH',
          'The order does not list exactly the current milestones',
        );
      }
      if (wanted.every((id, i) => id === current[i] && rows[i]!.position === i)) return null;
      return async () => {
        for (const [position, id] of wanted.entries()) {
          await tx.goalMilestone.update({ where: { id }, data: { position } });
        }
      };
    });
  }

  /**
   * Appends a progress entry: a `record`, or a `correction` / `void` that replaces an earlier
   * entry of the goal that still stands. Needs a goal with a target amount
   * (`GOAL_NOT_MEASURABLE`); dates never after the user's today (`DATE_IN_FUTURE`).
   */
  addEntry(
    userId: string,
    goalId: string,
    request: GoalProgressEntryCreateRequest,
    options: { now?: Date } = {},
  ): Promise<GoalProgress> {
    const now = options.now ?? new Date();
    return this.write(userId, goalId, request.expectedVersion, async (tx, goal) => {
      if (goal.targetValue === null) {
        throw new GoalWriteError(
          'GOAL_NOT_MEASURABLE',
          'Progress entries need a goal with a target amount',
        );
      }
      const count = await tx.goalProgressEntry.count({ where: { goalId: goal.id } });
      if (count >= GOAL_PROGRESS_ENTRY_MAX) {
        throw limitReached(
          'progress_limit',
          `A goal holds at most ${GOAL_PROGRESS_ENTRY_MAX} progress entries.`,
          GOAL_PROGRESS_ENTRY_MAX,
        );
      }
      let replaced: EntryRow | null = null;
      if (request.kind !== 'record') {
        replaced = await tx.goalProgressEntry.findFirst({
          where: { id: request.replacesId.toLowerCase(), goalId: goal.id },
          include: { replacedBy: { select: { id: true } } },
        });
        if (!replaced) throw new GoalChildNotFoundError('progress_entry');
        const { replacedBy } = replaced as EntryRow & { replacedBy: { id: string } | null };
        if (replacedBy !== null || replaced.kind === 'void') {
          throw new GoalWriteError(
            'PROGRESS_ENTRY_REPLACED',
            'The entry was already corrected or voided, or is a void',
            replacedBy === null ? undefined : { replacedById: replacedBy.id },
          );
        }
      }
      const date =
        request.kind === 'void'
          ? fromDbDate(replaced!.entryDate)
          : (request.date ??
            (request.kind === 'correction'
              ? fromDbDate(replaced!.entryDate)
              : await todayOf(tx, userId, now)));
      if (request.kind !== 'void' && date > (await todayOf(tx, userId, now))) {
        throw new GoalWriteError('DATE_IN_FUTURE', 'The date is after the user’s today', {
          field: 'body.date',
        });
      }
      const work: Work = async () => {
        await tx.goalProgressEntry.create({
          data: {
            goalId: goal.id,
            userId,
            kind: request.kind,
            amount: request.kind === 'void' ? null : request.amount,
            entryDate: toDbDate(date),
            note: request.note,
            replacesId: replaced?.id ?? null,
          },
        });
      };
      return work;
    });
  }

  /**
   * A write to one of the user's writable goals (not deleted, not archived) that bumps its
   * version: `plan` checks and returns the work, or `null` for a no-op (answered as is, no
   * version check).
   */
  private async write(
    userId: string,
    goalId: string,
    expectedVersion: number | undefined,
    plan: (tx: DatabaseTransaction, goal: GoalRow) => Promise<Work | null>,
  ): Promise<GoalProgress> {
    if (!UUID.test(goalId)) throw new GoalNotFoundError();
    return this.prisma.$transaction(async (tx) => {
      const goal = await lockGoalRow(tx, userId, goalId.toLowerCase());
      if (!goal) throw new GoalNotFoundError();
      if (goal.archivedAt !== null) {
        throw new GoalWriteError('GOAL_ARCHIVED', 'The goal is archived; restore it first');
      }
      const work = await plan(tx, goal);
      if (work === null) return readProgress(tx, goal);
      if (expectedVersion !== undefined && expectedVersion !== goal.version) {
        throw versionConflict(goal.version);
      }
      await work();
      const updated = await tx.goal.update({
        where: { id: goal.id },
        data: { version: { increment: 1 } },
      });
      return readProgress(tx, updated);
    });
  }
}
