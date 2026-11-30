import { Injectable } from '@nestjs/common';
import { addDays, analyzePlanner, daysBetween, localDateAt } from '@habit/habit-engine';
import {
  PLANNER_DEFAULT_WINDOW,
  PLANNER_LIMITS,
  type PlannerAvailability,
  type PlannerBlock,
  type PlannerView,
} from '@habit/shared-types';
import {
  plannerBlockIssues,
  type PlannerAvailabilityUpdateRequest,
  type PlannerBlockCreateRequest,
  type PlannerBlockUpdateRequest,
} from '@habit/shared-validation';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { fromDbDate, toDbDate } from '../habits/index.js';

/** No block (or task) of this user with this id — missing and someone else's look the same. */
export class PlannerNotFoundError extends Error {
  override readonly name = 'PlannerNotFoundError';
  constructor(readonly what: 'block' | 'task' = 'block') {
    super(`${what} not found`);
  }
}

export type PlannerWriteErrorCode =
  'VERSION_CONFLICT' | 'TASK_ARCHIVED' | 'CONFLICT' | 'INVALID_INPUT';

/** Why a planner write was refused; the HTTP layer maps each to an error code. */
export class PlannerWriteError extends Error {
  override readonly name = 'PlannerWriteError';
  constructor(
    readonly code: PlannerWriteErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const BLOCK_INCLUDE = {
  task: {
    select: {
      id: true,
      title: true,
      status: true,
      dueDate: true,
      estimatedMinutes: true,
      archivedAt: true,
      deletedAt: true,
    },
  },
} as const satisfies Prisma.PlannerBlockInclude;

type BlockRow = Prisma.PlannerBlockGetPayload<{ include: typeof BLOCK_INCLUDE }>;

export function toPlannerBlock(row: BlockRow): PlannerBlock {
  const task = row.task;
  return {
    id: row.id,
    date: fromDbDate(row.date),
    startMinute: row.startMinute,
    endMinute: row.endMinute,
    kind: row.kind,
    title: row.title,
    notes: row.notes,
    bufferBeforeMinutes: row.bufferBeforeMinutes,
    bufferAfterMinutes: row.bufferAfterMinutes,
    taskId: row.taskId,
    task: task
      ? {
          id: task.id,
          title: task.title,
          status: task.status,
          dueDate: task.dueDate ? fromDbDate(task.dueDate) : null,
          estimatedMinutes: task.estimatedMinutes,
          state: task.deletedAt ? 'deleted' : task.archivedAt ? 'archived' : 'active',
        }
      : null,
    version: row.version,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** The availability answer from the stored rows (none = the defaults, every day). */
export function toAvailability(
  rows: readonly { weekday: number; startMinute: number | null; endMinute: number | null }[],
): PlannerAvailability {
  if (rows.length === 0) {
    return {
      isDefault: true,
      days: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({ weekday, ...PLANNER_DEFAULT_WINDOW })),
    };
  }
  return {
    isDefault: false,
    days: [1, 2, 3, 4, 5, 6, 7].map((weekday) => {
      const row = rows.find((r) => r.weekday === weekday);
      return {
        weekday,
        startMinute: row?.startMinute ?? null,
        endMinute: row?.endMinute ?? null,
      };
    }),
  };
}

const versionConflict = (currentVersion: number) =>
  new PlannerWriteError('VERSION_CONFLICT', 'The block changed since it was read', {
    currentVersion,
  });

/**
 * The planner (backlog P4-07, ADR-0045): time blocks on the owner's local dates, available hours
 * per weekday, and the view that answers both with the conflicts the pure engine
 * (`analyzePlanner`, `@habit/habit-engine`) flags. Conflicts never refuse a write. Owner-scoped:
 * another user's block or task is indistinguishable from a missing one. Block writes lock the row
 * (`FOR UPDATE`); `expectedVersion` refuses a stale write with `VERSION_CONFLICT`. At most
 * {@link PLANNER_LIMITS.blocksPerDayMax} blocks per date (a transaction-scoped advisory lock per
 * user and date makes the count exact).
 */
@Injectable()
export class PlannerService {
  constructor(private readonly prisma: PrismaService) {}

  async view(
    userId: string,
    range: { from: string; to: string },
    options: { now?: Date } = {},
  ): Promise<PlannerView> {
    const now = options.now ?? new Date();
    const [prefs, rows, availabilityRows] = await Promise.all([
      this.prisma.userPreference.findUnique({ where: { userId }, select: { timezone: true } }),
      this.prisma.plannerBlock.findMany({
        where: { userId, date: { gte: toDbDate(range.from), lte: toDbDate(range.to) } },
        include: BLOCK_INCLUDE,
        orderBy: [{ date: 'asc' }, { startMinute: 'asc' }, { endMinute: 'asc' }, { id: 'asc' }],
      }),
      this.prisma.plannerAvailability.findMany({ where: { userId } }),
    ]);
    const timeZone = prefs?.timezone ?? 'UTC';
    const blocks = rows.map(toPlannerBlock);
    const availability = toAvailability(availabilityRows);
    const dates = Array.from({ length: daysBetween(range.from, range.to) + 1 }, (_, i) =>
      addDays(range.from, i),
    );
    const analysis = analyzePlanner({
      dates,
      availability: Object.fromEntries(
        availability.days.map((d) => [
          d.weekday,
          d.startMinute === null || d.endMinute === null
            ? null
            : { startMinute: d.startMinute, endMinute: d.endMinute },
        ]),
      ),
      blocks: blocks.map((b) => ({
        id: b.id,
        date: b.date,
        startMinute: b.startMinute,
        endMinute: b.endMinute,
        bufferBeforeMinutes: b.bufferBeforeMinutes,
        bufferAfterMinutes: b.bufferAfterMinutes,
        task: b.task
          ? {
              dueDate: b.task.dueDate,
              open:
                b.task.state === 'active' &&
                (b.task.status === 'todo' || b.task.status === 'in_progress'),
            }
          : null,
      })),
    });
    return {
      from: range.from,
      to: range.to,
      today: localDateAt(now, timeZone),
      timeZone,
      days: analysis.days.map((d) => ({
        date: d.date,
        weekday: d.weekday,
        startMinute: d.window?.startMinute ?? null,
        endMinute: d.window?.endMinute ?? null,
        availableMinutes: d.availableMinutes,
        plannedMinutes: d.plannedMinutes,
        freeMinutes: d.freeMinutes,
        overCapacity: d.overCapacity,
      })),
      blocks,
      conflicts: analysis.conflicts.map((c) => ({
        type: c.kind,
        date: c.date,
        blockIds: c.blockIds,
      })),
      availability,
    };
  }

  async createBlock(userId: string, request: PlannerBlockCreateRequest): Promise<PlannerBlock> {
    return this.prisma.$transaction(async (tx) => {
      let title = request.title;
      const taskId = request.kind === 'task' ? (request.taskId ?? null) : null;
      if (taskId !== null) {
        const task = await linkableTask(tx, userId, taskId);
        title ??= task.title;
      }
      await assertRoomOn(tx, userId, request.date);
      const row = await tx.plannerBlock.create({
        data: {
          userId,
          date: toDbDate(request.date),
          startMinute: request.startMinute,
          endMinute: request.endMinute,
          kind: request.kind,
          taskId,
          title: title ?? '',
          notes: request.notes ?? null,
          bufferBeforeMinutes: request.bufferBeforeMinutes,
          bufferAfterMinutes: request.bufferAfterMinutes,
        },
        include: BLOCK_INCLUDE,
      });
      return toPlannerBlock(row);
    });
  }

  async updateBlock(
    userId: string,
    blockId: string,
    request: PlannerBlockUpdateRequest,
  ): Promise<PlannerBlock> {
    return this.prisma.$transaction(async (tx) => {
      const row = await lockBlock(tx, userId, blockId);
      const current = toPlannerBlock(row);
      const kind = request.kind ?? current.kind;
      const taskId =
        kind !== 'task' ? null : request.taskId !== undefined ? request.taskId : current.taskId;
      const merged = {
        date: request.date ?? current.date,
        startMinute: request.startMinute ?? current.startMinute,
        endMinute: request.endMinute ?? current.endMinute,
        kind,
        taskId,
        title: request.title ?? current.title,
        notes: request.notes !== undefined ? request.notes : current.notes,
        bufferBeforeMinutes: request.bufferBeforeMinutes ?? current.bufferBeforeMinutes,
        bufferAfterMinutes: request.bufferAfterMinutes ?? current.bufferAfterMinutes,
      };
      const changed = (Object.keys(merged) as (keyof typeof merged)[]).filter(
        (key) => merged[key] !== current[key],
      );
      if (changed.length === 0) return current;
      if (request.expectedVersion !== undefined && request.expectedVersion !== row.version) {
        throw versionConflict(row.version);
      }
      const issues = plannerBlockIssues(merged);
      if (kind === 'task' && taskId === null && request.taskId === null) {
        issues.push({ path: ['taskId'], message: 'A task block needs a task' });
      }
      if (issues.length > 0) {
        throw new PlannerWriteError('INVALID_INPUT', 'The block would break its rules', {
          issues: issues.map((issue) => ({
            field: `body.${issue.path[0]}`,
            code: 'custom',
            message: issue.message,
          })),
        });
      }
      let title = merged.title;
      if (taskId !== null && taskId !== current.taskId) {
        const task = await linkableTask(tx, userId, taskId);
        if (request.title === undefined) title = task.title;
      }
      if (merged.date !== current.date) await assertRoomOn(tx, userId, merged.date);
      const updated = await tx.plannerBlock.update({
        where: { id: row.id },
        data: {
          date: toDbDate(merged.date),
          startMinute: merged.startMinute,
          endMinute: merged.endMinute,
          kind: merged.kind,
          taskId,
          title,
          notes: merged.notes,
          bufferBeforeMinutes: merged.bufferBeforeMinutes,
          bufferAfterMinutes: merged.bufferAfterMinutes,
          version: { increment: 1 },
        },
        include: BLOCK_INCLUDE,
      });
      return toPlannerBlock(updated);
    });
  }

  async deleteBlock(userId: string, blockId: string, expectedVersion?: number): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const row = await lockBlock(tx, userId, blockId);
      if (expectedVersion !== undefined && expectedVersion !== row.version) {
        throw versionConflict(row.version);
      }
      await tx.plannerBlock.delete({ where: { id: row.id } });
    });
  }

  async availability(userId: string): Promise<PlannerAvailability> {
    return toAvailability(await this.prisma.plannerAvailability.findMany({ where: { userId } }));
  }

  async saveAvailability(
    userId: string,
    request: PlannerAvailabilityUpdateRequest,
  ): Promise<PlannerAvailability> {
    return this.prisma.$transaction(async (tx) => {
      for (const day of request.days) {
        await tx.plannerAvailability.upsert({
          where: { userId_weekday: { userId, weekday: day.weekday } },
          create: {
            userId,
            weekday: day.weekday,
            startMinute: day.startMinute,
            endMinute: day.endMinute,
          },
          update: { startMinute: day.startMinute, endMinute: day.endMinute },
        });
      }
      return toAvailability(await tx.plannerAvailability.findMany({ where: { userId } }));
    });
  }
}

/** Locks one of the user's blocks (`FOR UPDATE`) and returns it with its task. */
async function lockBlock(
  tx: DatabaseTransaction,
  userId: string,
  blockId: string,
): Promise<BlockRow> {
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM planner_blocks
    WHERE id = ${blockId}::uuid AND user_id = ${userId}::uuid
    FOR UPDATE`;
  if (!locked[0]) throw new PlannerNotFoundError('block');
  return tx.plannerBlock.findUniqueOrThrow({ where: { id: locked[0].id }, include: BLOCK_INCLUDE });
}

/** One of the user's tasks that may get a new block: not deleted (404), not archived (409). */
async function linkableTask(tx: DatabaseTransaction, userId: string, taskId: string) {
  const task = await tx.task.findFirst({
    where: { id: taskId.toLowerCase(), userId, deletedAt: null },
    select: { id: true, title: true, archivedAt: true },
  });
  if (!task) throw new PlannerNotFoundError('task');
  if (task.archivedAt !== null) {
    throw new PlannerWriteError('TASK_ARCHIVED', 'The task is archived');
  }
  return task;
}

/** Refuses a block on a date that already has the most blocks (exact under concurrency). */
async function assertRoomOn(tx: DatabaseTransaction, userId: string, date: string) {
  await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${`planner:${userId}:${date}`}))`;
  const count = await tx.plannerBlock.count({ where: { userId, date: toDbDate(date) } });
  if (count >= PLANNER_LIMITS.blocksPerDayMax) {
    throw new PlannerWriteError('CONFLICT', 'That day has the most blocks', {
      reason: 'block_limit',
      limit: PLANNER_LIMITS.blocksPerDayMax,
    });
  }
}
