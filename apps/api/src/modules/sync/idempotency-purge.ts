import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/index.js';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';

/**
 * Purge of expired idempotency records (P8-03, ADR-0069): an operation id is remembered for 7
 * days; this hourly job deletes the rows past `expires_at`. Batched, idempotent; logs counts only.
 */
export const IDEMPOTENCY_PURGE_POLICY = { batchSize: 1000 } as const;

export const IDEMPOTENCY_PURGE_JOB = defineJob({
  name: 'sync.idempotency-purge',
  queue: 'system',
  schema: z.strictObject({}),
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 } },
});

/** Hourly at minute 25 (UTC): no other hourly job runs then (analytics every 15 min, experiments :20, reviews :40). */
export const IDEMPOTENCY_PURGE_SCHEDULE = defineSchedule({
  id: 'sync.idempotency-purge-hourly',
  job: IDEMPOTENCY_PURGE_JOB,
  cron: '25 * * * *',
  payload: {},
  description: 'Delete expired idempotency records (ADR-0069).',
});

/** Every recurring job of the sync module, for the worker's `JOB_SCHEDULES` (ADR-0026). */
export const SYNC_SCHEDULES = [IDEMPOTENCY_PURGE_SCHEDULE] as const;

@Injectable()
export class IdempotencyPurgeService {
  private readonly logger = new Logger('IdempotencyPurge');

  constructor(private readonly prisma: PrismaService) {}

  /** Deletes every record that expired at or before `now`; returns how many. */
  async purge(
    now = new Date(),
    batchSize: number = IDEMPOTENCY_PURGE_POLICY.batchSize,
  ): Promise<number> {
    const where = { expiresAt: { lte: now } };
    let total = 0;
    for (;;) {
      const ids = await this.prisma.idempotencyKey.findMany({
        where,
        orderBy: { expiresAt: 'asc' },
        take: batchSize,
        select: { id: true },
      });
      if (ids.length === 0) break;
      const { count } = await this.prisma.idempotencyKey.deleteMany({
        where: { id: { in: ids.map((r) => r.id) }, ...where },
      });
      total += count;
      if (ids.length < batchSize) break;
    }
    this.logger.log({ msg: 'expired idempotency records purged', records: total });
    return total;
  }
}

/** Worker handler for `sync.idempotency-purge`. */
@Injectable()
export class IdempotencyPurgeHandler {
  readonly definition = IDEMPOTENCY_PURGE_JOB;

  constructor(private readonly purger: IdempotencyPurgeService) {}

  async handle(): Promise<void> {
    await this.purger.purge();
  }
}
