import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';
import { GeneratedReviewsService } from './generated-reviews.service.js';

/** Users per read of the hourly generation batch. */
export const GENERATED_REVIEW_JOB_POLICY = { batchSize: 100 } as const;

/**
 * Hourly (P6-06, ADR-0060): store the generated weekly and monthly reviews of every period that
 * closed in the user's own time zone (due at local 00:30 of the day after it ends). Idempotent
 * (advisory lock + upsert per user), no payload, user by user (one user's failure is logged and
 * the batch goes on), counts only in the logs.
 */
export const REVIEWS_GENERATE_JOB = defineJob({
  name: 'reviews.generate',
  queue: 'system',
  schema: z.strictObject({}),
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 } },
});

/**
 * Minute 40 of every hour (ADR-0026 addendum): a period closes at the user's local midnight and
 * is due from 00:30, so an hourly run stores it within about an hour in every time zone (also
 * those with a :30 or :45 offset); away from the :20 experiments run and the 00:10 analytics
 * materialisation.
 */
export const REVIEWS_GENERATE_SCHEDULE = defineSchedule({
  id: 'reviews.generate-hourly',
  job: REVIEWS_GENERATE_JOB,
  cron: '40 * * * *',
  payload: {},
  description:
    'Generate weekly and monthly reviews of closed periods per user time zone (ADR-0060).',
});

/** Every recurring job of the reviews module, for the worker's `JOB_SCHEDULES`. */
export const REVIEW_SCHEDULES = [REVIEWS_GENERATE_SCHEDULE] as const;

@Injectable()
export class ReviewsGenerateHandler {
  readonly definition = REVIEWS_GENERATE_JOB;
  private readonly logger = new Logger('ReviewsGenerate');

  constructor(private readonly reviews: GeneratedReviewsService) {}

  async handle(): Promise<void> {
    await this.run(new Date());
  }

  /** One pass over every user as of `now` (tests call it with a controlled clock). */
  async run(now: Date): Promise<{ users: number; failed: number; written: number }> {
    let cursor: string | null = null;
    let users = 0;
    let failed = 0;
    let written = 0;
    for (;;) {
      const batch = await this.reviews.userBatch(cursor, GENERATED_REVIEW_JOB_POLICY.batchSize);
      for (const userId of batch) {
        try {
          written += await this.reviews.generateForUser(userId, { now });
          users += 1;
        } catch (error) {
          failed += 1;
          this.logger.error({
            msg: 'review generation failed for a user',
            job: this.definition.name,
            userId,
            error: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
      if (batch.length < GENERATED_REVIEW_JOB_POLICY.batchSize) break;
      cursor = batch.at(-1)!;
    }
    if (written + failed > 0) {
      this.logger.log({ msg: 'reviews generated', users, failed, written });
    }
    return { users, failed, written };
  }
}
