import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';
import { AnalyticsService } from './analytics.service.js';

/**
 * Worker jobs of the analytics module (backlog P6-01, ADR-0055). Both are idempotent, carry no
 * payload, work user by user (one user's failure is logged and the batch goes on) and log counts
 * only.
 */
export const ANALYTICS_JOB_POLICY = {
  /** Users per read of the nightly batch. */
  batchSize: 100,
  /** Most users one stale sweep handles; the rest wait for the next run. */
  sweepUsersMax: 500,
} as const;

/** Nightly: materialise the closed periods of the last 8 local days of every user. */
export const ANALYTICS_MATERIALISE_JOB = defineJob({
  name: 'analytics.materialise',
  queue: 'system',
  schema: z.strictObject({}),
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 } },
});

/** Every 15 minutes: recompute snapshots that corrections marked stale (debounce window). */
export const ANALYTICS_RECOMPUTE_JOB = defineJob({
  name: 'analytics.recompute-stale',
  queue: 'system',
  schema: z.strictObject({}),
  options: { attempts: 2, backoff: { type: 'exponential' as const, delay: 30_000 } },
});

/**
 * 00:10 UTC (03:40 Tehran), after the 23:30–23:55 purges, so erased rows are not summarised. Any
 * UTC time works: "yesterday" is a closed local day in every zone at any instant, and the last 8
 * days are recomputed each night (ADR-0055 §3).
 */
export const ANALYTICS_MATERIALISE_SCHEDULE = defineSchedule({
  id: 'analytics.materialise-daily',
  job: ANALYTICS_MATERIALISE_JOB,
  cron: '10 0 * * *',
  payload: {},
  description: 'Store metric values of closed periods of the last 8 local days (ADR-0055).',
});

export const ANALYTICS_RECOMPUTE_SCHEDULE = defineSchedule({
  id: 'analytics.recompute-stale-15m',
  job: ANALYTICS_RECOMPUTE_JOB,
  cron: '*/15 * * * *',
  payload: {},
  description: 'Recompute snapshots marked stale by corrections (ADR-0055).',
});

/** Every recurring job of the analytics module, for the worker's `JOB_SCHEDULES` (ADR-0026). */
export const ANALYTICS_SCHEDULES = [
  ANALYTICS_MATERIALISE_SCHEDULE,
  ANALYTICS_RECOMPUTE_SCHEDULE,
] as const;

@Injectable()
export class AnalyticsMaterialiseHandler {
  readonly definition = ANALYTICS_MATERIALISE_JOB;
  private readonly logger = new Logger('AnalyticsMaterialise');

  constructor(private readonly analytics: AnalyticsService) {}

  async handle(): Promise<void> {
    const now = new Date();
    let cursor: string | null = null;
    let users = 0;
    let failed = 0;
    let rows = 0;
    for (;;) {
      const batch = await this.analytics.userBatch(cursor, ANALYTICS_JOB_POLICY.batchSize);
      for (const userId of batch) {
        try {
          rows += await this.analytics.materialise(userId, { now });
          users += 1;
        } catch (error) {
          failed += 1;
          this.analytics.logFailure(this.definition.name, userId, error);
        }
      }
      if (batch.length < ANALYTICS_JOB_POLICY.batchSize) break;
      cursor = batch.at(-1)!;
    }
    this.logger.log({ msg: 'analytics materialised', users, failed, rows });
  }
}

@Injectable()
export class AnalyticsRecomputeHandler {
  readonly definition = ANALYTICS_RECOMPUTE_JOB;
  private readonly logger = new Logger('AnalyticsRecompute');

  constructor(private readonly analytics: AnalyticsService) {}

  async handle(): Promise<void> {
    const users = await this.analytics.staleUsers(ANALYTICS_JOB_POLICY.sweepUsersMax);
    let failed = 0;
    let rows = 0;
    for (const userId of users) {
      try {
        rows += await this.analytics.recomputeStale(userId);
      } catch (error) {
        failed += 1;
        this.analytics.logFailure(this.definition.name, userId, error);
      }
    }
    if (users.length > 0) {
      this.logger.log({ msg: 'stale analytics recomputed', users: users.length, failed, rows });
    }
  }
}
