import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';
import { ExperimentService } from './experiments.service.js';

/** Users per read of the hourly experiments batch. */
export const EXPERIMENT_JOB_POLICY = { batchSize: 100 } as const;

/**
 * Hourly (P6-05, ADR-0059): start planned experiments whose start has come and evaluate those
 * whose window has closed, each on its user's own local date. Idempotent (a row moved once is
 * not moved again), no payload, user by user (one user's failure is logged and the batch goes
 * on), counts only in the logs.
 */
export const EXPERIMENTS_ADVANCE_JOB = defineJob({
  name: 'experiments.advance',
  queue: 'system',
  schema: z.strictObject({}),
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 } },
});

/**
 * Minute 20 of every hour (ADR-0026 addendum): a window closes at the user's local midnight, so
 * an hourly run evaluates it within an hour in every time zone; away from the 00:10 analytics
 * materialisation and the purges.
 */
export const EXPERIMENTS_ADVANCE_SCHEDULE = defineSchedule({
  id: 'experiments.advance-hourly',
  job: EXPERIMENTS_ADVANCE_JOB,
  cron: '20 * * * *',
  payload: {},
  description: 'Start due experiments and evaluate closed ones per user local date (ADR-0059).',
});

/** Every recurring job of the recommendations module, for the worker's `JOB_SCHEDULES`. */
export const EXPERIMENT_SCHEDULES = [EXPERIMENTS_ADVANCE_SCHEDULE] as const;

@Injectable()
export class ExperimentsAdvanceHandler {
  readonly definition = EXPERIMENTS_ADVANCE_JOB;
  private readonly logger = new Logger('ExperimentsAdvance');

  constructor(private readonly experiments: ExperimentService) {}

  async handle(): Promise<void> {
    const now = new Date();
    let cursor: string | null = null;
    let users = 0;
    let failed = 0;
    let started = 0;
    let evaluated = 0;
    for (;;) {
      const batch = await this.experiments.usersWithOpenExperiments(
        cursor,
        EXPERIMENT_JOB_POLICY.batchSize,
      );
      for (const userId of batch) {
        try {
          const done = await this.experiments.advanceUser(userId, { now });
          started += done.started;
          evaluated += done.evaluated;
          users += 1;
        } catch (error) {
          failed += 1;
          this.logger.error({
            msg: 'experiments advance failed for a user',
            job: this.definition.name,
            userId,
            error: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
      if (batch.length < EXPERIMENT_JOB_POLICY.batchSize) break;
      cursor = batch.at(-1)!;
    }
    if (users + failed > 0) {
      this.logger.log({ msg: 'experiments advanced', users, failed, started, evaluated });
    }
  }
}
