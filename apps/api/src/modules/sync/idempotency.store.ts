import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../database/index.js';
import { Prisma } from '../../generated/prisma/client.js';
import { IDEMPOTENCY_TTL_MS, decide, type IdempotencyDecision } from './idempotency.js';

const UNIQUE_VIOLATION = 'P2002';

export interface ClaimInput {
  userId: string;
  key: string;
  method: string;
  route: string;
  hash: string;
}

/** `claimed`: this attempt runs the handler and owns record `id`; otherwise see {@link decide}. */
export type ClaimResult =
  { kind: 'claimed'; id: string } | Exclude<IdempotencyDecision, { kind: 'take_over' }>;

/**
 * The `idempotency_keys` table (P8-03, ADR-0069). Claiming inserts an `in_progress` row; the
 * unique `(user_id, key)` makes concurrent attempts race on the insert, so exactly one runs.
 * Every query is scoped by `userId`: another user's id is a different row.
 */
@Injectable()
export class IdempotencyStore {
  constructor(private readonly prisma: PrismaService) {}

  async claim(input: ClaimInput, now = new Date()): Promise<ClaimResult> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const id = randomUUID();
      try {
        await this.prisma.idempotencyKey.create({
          data: {
            id,
            userId: input.userId,
            key: input.key,
            method: input.method,
            route: input.route,
            requestHash: input.hash,
            status: 'in_progress',
            createdAt: now,
            expiresAt: new Date(now.getTime() + IDEMPOTENCY_TTL_MS),
          },
        });
        return { kind: 'claimed', id };
      } catch (error) {
        if (
          !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          error.code !== UNIQUE_VIOLATION
        ) {
          throw error;
        }
      }
      const existing = await this.prisma.idempotencyKey.findUnique({
        where: { userId_key: { userId: input.userId, key: input.key } },
      });
      if (!existing) continue; // released or purged in between: try the insert again
      const decision = decide(
        {
          requestHash: existing.requestHash,
          status: existing.status === 'completed' ? 'completed' : 'in_progress',
          responseStatus: existing.responseStatus,
          responseBody: existing.responseBody,
          createdAt: existing.createdAt,
          expiresAt: existing.expiresAt,
        },
        input.hash,
        now,
      );
      if (decision.kind !== 'take_over') return decision;
      // Expired or abandoned: remove exactly that row (unchanged since read), then insert again.
      await this.prisma.idempotencyKey.deleteMany({
        where: { id: existing.id, userId: input.userId, createdAt: existing.createdAt },
      });
    }
    return { kind: 'in_progress' };
  }

  /** Stores the handler's response on the claimed record. */
  async complete(id: string, userId: string, status: number, body: unknown, now = new Date()) {
    await this.prisma.idempotencyKey.updateMany({
      where: { id, userId, status: 'in_progress' },
      data: {
        status: 'completed',
        responseStatus: status,
        responseBody:
          body === undefined || body === null ? Prisma.JsonNull : (body as Prisma.InputJsonValue),
        completedAt: now,
      },
    });
  }

  /** The handler failed: forget the claim, so a retry runs again (errors are never replayed). */
  async release(id: string, userId: string): Promise<void> {
    await this.prisma.idempotencyKey.deleteMany({ where: { id, userId, status: 'in_progress' } });
  }
}
