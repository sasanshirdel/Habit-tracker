import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { HabitBatchCreateRequest } from '@habit/shared-validation';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { Prisma } from '../../generated/prisma/client.js';
import {
  lockCategoryList,
  lockHabitList,
  nextCategoryPosition,
  nextHabitPosition,
} from './habit-locks.js';
import { HabitCategoryNotFoundError, createHabitIn } from './habit.repository.js';
import { HabitWriteError } from './habit.service.js';

const UNIQUE_VIOLATION = 'P2002';
const FOREIGN_KEY_VIOLATION = 'P2003';

export interface HabitBatchOutcome {
  /** The habits added, in request order. */
  habitIds: string[];
  /** Categories the batch created because the user had none of that name. */
  categoriesCreated: number;
  /** `true` when this `operationId` had already been accepted: nothing was written again. */
  replayed: boolean;
}

function knownError(error: unknown, code: string): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === code;
}

function reused(): HabitWriteError {
  return new HabitWriteError(
    'IDEMPOTENCY_KEY_REUSED',
    'This operation id was already used for a different request',
  );
}

/** SHA-256 of the validated request (its parsed form is key-ordered by the schema). */
export function batchRequestHash(request: HabitBatchCreateRequest): string {
  return createHash('sha256').update(JSON.stringify(request.items)).digest('hex');
}

/**
 * Adds several habits in one transaction (backlog P3-10, ADR-0038): the template library's
 * "add" and the onboarding starter routine. Each item is a full create body, optionally filed under
 * a category *name* — reused case-insensitively, created at the end of the list otherwise. All or
 * nothing; idempotent by `operationId` (a receipt row keyed by user + operation id).
 *
 * Locks: the category list lock, then the habit list lock (ADR-0032's order: list locks before
 * row locks; no other writer takes both list locks).
 */
@Injectable()
export class HabitBatchService {
  constructor(private readonly prisma: PrismaService) {}

  async createFromTemplates(
    userId: string,
    request: HabitBatchCreateRequest,
    options: { now?: Date } = {},
  ): Promise<HabitBatchOutcome> {
    const now = options.now ?? new Date();
    const hash = batchRequestHash(request);
    const earlier = await this.findReceipt(this.prisma, userId, request.operationId);
    if (earlier) return this.replay(earlier, hash);
    try {
      return await this.prisma.$transaction((tx) => this.write(tx, userId, request, hash, now));
    } catch (error) {
      if (knownError(error, UNIQUE_VIOLATION)) {
        // A concurrent retry with the same operation id won the race: answer its result.
        const winner = await this.findReceipt(this.prisma, userId, request.operationId);
        if (winner) return this.replay(winner, hash);
      }
      if (knownError(error, FOREIGN_KEY_VIOLATION)) throw new HabitCategoryNotFoundError();
      throw error;
    }
  }

  private async write(
    tx: DatabaseTransaction,
    userId: string,
    request: HabitBatchCreateRequest,
    hash: string,
    now: Date,
  ): Promise<HabitBatchOutcome> {
    const names = [
      ...new Set(request.items.flatMap((i) => (i.categoryName === null ? [] : [i.categoryName]))),
    ];
    const categoryIds = new Map<string, string>();
    let categoriesCreated = 0;
    if (names.length > 0) {
      await lockCategoryList(tx, userId);
      for (const name of names) {
        // citext comparison: "health" reuses the user's "Health".
        const found = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM habit_categories WHERE user_id = ${userId}::uuid AND name = ${name}::citext`;
        const existing = found[0]?.id;
        if (existing) {
          categoryIds.set(name, existing);
          continue;
        }
        const color = request.items.find((i) => i.categoryName === name)?.habit.color ?? null;
        const created = await tx.habitCategory.create({
          data: { userId, name, color, position: await nextCategoryPosition(tx, userId) },
        });
        categoryIds.set(name, created.id);
        categoriesCreated += 1;
      }
    }
    await lockHabitList(tx, userId);
    let position = await nextHabitPosition(tx, userId);
    const habitIds: string[] = [];
    for (const item of request.items) {
      const { habit } = item;
      const categoryId =
        item.categoryName !== null
          ? categoryIds.get(item.categoryName)!
          : habit.categoryId === null
            ? null
            : habit.categoryId.toLowerCase();
      const created = await createHabitIn(
        tx,
        userId,
        {
          definition: {
            type: habit.type,
            unit: habit.unit,
            schedule: habit.schedule,
            target: habit.target,
            graceDays: habit.graceDays,
          },
          name: habit.name,
          description: habit.description,
          icon: habit.icon,
          color: habit.color,
          categoryId,
          goalId: habit.goalId === null ? null : habit.goalId.toLowerCase(),
          ...(habit.startsOn === undefined ? {} : { startsOn: habit.startsOn }),
          endsOn: habit.endsOn,
          preferredTime: habit.preferredTime,
          reminderTimes: habit.reminderTimes,
          position: position++,
        },
        now,
      );
      habitIds.push(created.habit.id);
    }
    await tx.habitBatchOperation.create({
      data: {
        userId,
        operationId: request.operationId,
        requestHash: hash,
        habitIds,
        categoriesCreated,
      },
    });
    return { habitIds, categoriesCreated, replayed: false };
  }

  private findReceipt(
    db: DatabaseTransaction | PrismaService,
    userId: string,
    operationId: string,
  ) {
    return db.habitBatchOperation.findUnique({
      where: { userId_operationId: { userId, operationId } },
    });
  }

  private replay(
    receipt: { requestHash: string; habitIds: string[]; categoriesCreated: number },
    hash: string,
  ): HabitBatchOutcome {
    if (receipt.requestHash !== hash) throw reused();
    return {
      habitIds: receipt.habitIds,
      categoriesCreated: receipt.categoriesCreated,
      replayed: true,
    };
  }
}
