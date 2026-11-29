import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/index.js';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';
import { GOAL_DELETED_RESTORE_MS } from './goal.service.js';

/**
 * Purge of deleted goals (backlog P4-01, ADR-0039), the same rules as habits (ADR-0032): a deleted
 * goal is restorable for 30 days; afterwards this daily job hard-deletes it. Undelete checks the
 * window itself, so a late purge never extends it. Batched, idempotent; logs counts only.
 */
export const GOAL_PURGE_POLICY = { batchSize: 500 } as const;

/** Worker job for the purge. No payload; idempotent. */
export const GOAL_PURGE_JOB = defineJob({
  name: 'goals.deleted-purge',
  queue: 'system',
  schema: z.strictObject({}),
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 } },
});

/** Daily at 23:50 UTC (03:20 Tehran); nothing depends on the order of the purges. */
export const GOAL_PURGE_SCHEDULE = defineSchedule({
  id: 'goals.deleted-purge-daily',
  job: GOAL_PURGE_JOB,
  cron: '50 23 * * *',
  payload: {},
  description: 'Erase goals deleted more than 30 days ago (ADR-0039).',
});

/** Every recurring job of the goals module, for the worker's `JOB_SCHEDULES` (ADR-0026). */
export const GOAL_SCHEDULES = [GOAL_PURGE_SCHEDULE] as const;

@Injectable()
export class GoalPurgeService {
  private readonly logger = new Logger('GoalPurge');

  constructor(private readonly prisma: PrismaService) {}

  /** Hard-deletes every goal deleted before `now − 30 days`; returns how many. */
  async purge(now = new Date(), batchSize: number = GOAL_PURGE_POLICY.batchSize): Promise<number> {
    const where = { deletedAt: { lt: new Date(now.getTime() - GOAL_DELETED_RESTORE_MS) } };
    let total = 0;
    for (;;) {
      const ids = await this.prisma.goal.findMany({
        where,
        orderBy: { deletedAt: 'asc' },
        take: batchSize,
        select: { id: true },
      });
      if (ids.length === 0) break;
      // The condition is repeated: a goal undeleted in between is left alone.
      const { count } = await this.prisma.goal.deleteMany({
        where: { id: { in: ids.map((r) => r.id) }, ...where },
      });
      total += count;
      if (ids.length < batchSize) break;
    }
    this.logger.log({ msg: 'deleted goals purged', goals: total });
    return total;
  }
}

/** Worker handler for `goals.deleted-purge` ({@link GoalPurgeService}). */
@Injectable()
export class GoalPurgeHandler {
  readonly definition = GOAL_PURGE_JOB;

  constructor(private readonly purger: GoalPurgeService) {}

  async handle(): Promise<void> {
    await this.purger.purge();
  }
}
