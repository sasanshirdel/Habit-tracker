import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { PrismaService } from '../../database/index.js';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';
import { TASK_DELETED_RESTORE_MS } from './task.service.js';

/**
 * Purge of deleted tasks (backlog P4-04, ADR-0040), the same rules as habits (ADR-0032): a deleted
 * task is restorable for 30 days; afterwards this daily job hard-deletes it. Undelete checks the
 * window itself, so a late purge never extends it. Erasing a parent erases its subtasks (FK cascade). Batched, idempotent; logs counts only.
 */
export const TASK_PURGE_POLICY = { batchSize: 500 } as const;

/** Worker job for the purge. No payload; idempotent. */
export const TASK_PURGE_JOB = defineJob({
  name: 'tasks.deleted-purge',
  queue: 'system',
  schema: z.strictObject({}),
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 } },
});

/** Daily at 23:35 UTC (03:05 Tehran); nothing depends on the order of the purges. */
export const TASK_PURGE_SCHEDULE = defineSchedule({
  id: 'tasks.deleted-purge-daily',
  job: TASK_PURGE_JOB,
  cron: '35 23 * * *',
  payload: {},
  description: 'Erase tasks deleted more than 30 days ago (ADR-0040).',
});

/** Every recurring job of the tasks module, for the worker's `JOB_SCHEDULES` (ADR-0026). */
export const TASK_SCHEDULES = [TASK_PURGE_SCHEDULE] as const;

@Injectable()
export class TaskPurgeService {
  private readonly logger = new Logger('TaskPurge');

  constructor(private readonly prisma: PrismaService) {}

  /** Hard-deletes every task deleted before `now − 30 days`; returns how many. */
  async purge(now = new Date(), batchSize: number = TASK_PURGE_POLICY.batchSize): Promise<number> {
    const where = { deletedAt: { lt: new Date(now.getTime() - TASK_DELETED_RESTORE_MS) } };
    let total = 0;
    for (;;) {
      const ids = await this.prisma.task.findMany({
        where,
        orderBy: { deletedAt: 'asc' },
        take: batchSize,
        select: { id: true },
      });
      if (ids.length === 0) break;
      // The condition is repeated: a task undeleted in between is left alone.
      const { count } = await this.prisma.task.deleteMany({
        where: { id: { in: ids.map((r) => r.id) }, ...where },
      });
      total += count;
      if (ids.length < batchSize) break;
    }
    this.logger.log({ msg: 'deleted tasks purged', tasks: total });
    return total;
  }
}

/** Worker handler for `tasks.deleted-purge` ({@link TaskPurgeService}). */
@Injectable()
export class TaskPurgeHandler {
  readonly definition = TASK_PURGE_JOB;

  constructor(private readonly purger: TaskPurgeService) {}

  async handle(): Promise<void> {
    await this.purger.purge();
  }
}
