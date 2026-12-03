import { Injectable, Logger } from '@nestjs/common';
import { NOTIFICATION_LIMITS } from '@habit/shared-types';
import type { z } from 'zod';
import { PrismaService } from '../../database/index.js';
import { NOTIFICATION_DELIVER_JOB, NOTIFICATIONS_PURGE_JOB } from './notification-jobs.js';
import { NotificationService } from './notification.service.js';

const DAY_MS = 86_400_000;

export const NOTIFICATION_PURGE_POLICY = {
  batchSize: 1000,
  retainHandledDays: NOTIFICATION_LIMITS.retainHandledDays,
} as const;

/**
 * Purge (P8-04, ADR-0070): deletes notifications past `expires_at`, and those read or dismissed
 * more than 30 days ago (their deliveries cascade). Batched, idempotent; logs counts only.
 */
@Injectable()
export class NotificationPurgeService {
  private readonly logger = new Logger('NotificationPurge');

  constructor(private readonly prisma: PrismaService) {}

  async purge(
    now = new Date(),
    batchSize: number = NOTIFICATION_PURGE_POLICY.batchSize,
  ): Promise<number> {
    const handledBefore = new Date(
      now.getTime() - NOTIFICATION_PURGE_POLICY.retainHandledDays * DAY_MS,
    );
    const where = {
      OR: [
        { expiresAt: { lte: now } },
        { readAt: { lte: handledBefore } },
        { dismissedAt: { lte: handledBefore } },
      ],
    };
    let total = 0;
    for (;;) {
      const ids = await this.prisma.notification.findMany({
        where,
        orderBy: { id: 'asc' },
        take: batchSize,
        select: { id: true },
      });
      if (ids.length === 0) break;
      const { count } = await this.prisma.notification.deleteMany({
        where: { id: { in: ids.map((r) => r.id) }, ...where },
      });
      total += count;
      if (ids.length < batchSize) break;
    }
    this.logger.log({ msg: 'notifications purged', notifications: total });
    return total;
  }
}

/** Worker handler for `notifications.purge`. */
@Injectable()
export class NotificationPurgeHandler {
  readonly definition = NOTIFICATIONS_PURGE_JOB;

  constructor(private readonly purger: NotificationPurgeService) {}

  async handle(): Promise<void> {
    await this.purger.purge();
  }
}

/** Worker handler for `notifications.deliver`. */
@Injectable()
export class NotificationDeliverHandler {
  readonly definition = NOTIFICATION_DELIVER_JOB;

  constructor(private readonly notifications: NotificationService) {}

  async handle(
    payload: z.output<typeof NOTIFICATION_DELIVER_JOB.schema>,
    /** The worker's `JobContext` (attempt numbers), structurally. */
    context?: { attempt: number; maxAttempts: number },
  ): Promise<void> {
    await this.notifications.deliver(
      payload.deliveryId,
      new Date(),
      context ?? { attempt: 1, maxAttempts: 1 },
    );
  }
}
