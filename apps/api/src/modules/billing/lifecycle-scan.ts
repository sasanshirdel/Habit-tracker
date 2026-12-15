import { Injectable, Logger } from '@nestjs/common';
import type { PlanAssignmentStatus, SubscriptionEvent } from '@habit/shared-types';
import { z } from 'zod';
import { PrismaService } from '../../database/index.js';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';
import { PAYMENTS_RECONCILE_SCHEDULE } from './payments-reconcile.js';
import { REFUNDS_RECONCILE_SCHEDULE } from './refunds-reconcile.js';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service.js';

/**
 * The lifecycle scan (backlog P9-03, ADR-0076): the clock of the subscription state machine. Every
 * hour it applies the time-driven events that are due at `now` (UTC instants only, so time zones
 * and DST play no part):
 * - `trial` whose period ended → `expire` (back to free);
 * - `canceled` whose period ended (cancel at period end) → `expire`;
 * - `active` whose period ended unrenewed → `period_ended` (→ `grace`, manual renewal; or
 *   `past_due`, auto renewal);
 * - `past_due` / `grace` past the grace cutoff → `expire`.
 * Each through `SubscriptionLifecycleService` with `expectStatus` (re-checked under the row lock)
 * and a deterministic event key (`scan:<event>:<assignment>:<cutoff>`), so overlapping or repeated
 * runs apply each event once. Logs counts only.
 */
export const LIFECYCLE_SCAN_POLICY = { batchSize: 200, maxPerRun: 5000 } as const;

export const LIFECYCLE_SCAN_JOB = defineJob({
  name: 'billing.lifecycle-scan',
  queue: 'system',
  schema: z.strictObject({}),
  // A retry re-runs the scan; event keys keep every transition to one.
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 } },
});

/**
 * Hourly at minute 13 (UTC; ADR-0026 addendum): a minute no other job uses (analytics
 * :00/:15/:30/:45, reminders :02/:07/…/:57, experiments :20, idempotency purge :25, reviews :40,
 * the daily jobs at 00:10, 01:05 and 23:30–23:55).
 */
export const LIFECYCLE_SCAN_SCHEDULE = defineSchedule({
  id: 'billing.lifecycle-scan-hourly',
  job: LIFECYCLE_SCAN_JOB,
  cron: '13 * * * *',
  payload: {},
  description:
    'Apply due subscription lifecycle events: end trials, canceled periods and grace (ADR-0076).',
});

/** Every recurring job of the billing module, for the worker's `JOB_SCHEDULES`. */
export const BILLING_SCHEDULES = [
  LIFECYCLE_SCAN_SCHEDULE,
  PAYMENTS_RECONCILE_SCHEDULE,
  REFUNDS_RECONCILE_SCHEDULE,
] as const;

interface DueRow {
  id: string;
  userId: string;
  status: string;
  endsAt: Date | null;
  graceEndsAt: Date | null;
}

export type LifecycleScanCounts = Record<'expired' | 'periodEnded' | 'skipped' | 'failed', number>;

@Injectable()
export class LifecycleScanService {
  private readonly logger = new Logger('LifecycleScan');

  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycle: SubscriptionLifecycleService,
  ) {}

  /** Applies every event due at `now`; returns counts. Idempotent. */
  async scan(
    now: Date = new Date(),
    policy: { batchSize: number; maxPerRun: number } = LIFECYCLE_SCAN_POLICY,
  ): Promise<LifecycleScanCounts> {
    const counts: LifecycleScanCounts = { expired: 0, periodEnded: 0, skipped: 0, failed: 0 };
    const excludedIds: string[] = [];
    let seen = 0;
    while (seen < policy.maxPerRun) {
      const due: DueRow[] = await this.prisma.userPlanAssignment.findMany({
        where: {
          id: { notIn: excludedIds },
          OR: [
            { status: { in: ['trial', 'active'] }, endsAt: { lte: now } },
            { status: 'canceled', OR: [{ endsAt: { lte: now } }, { endsAt: null }] },
            { status: { in: ['past_due', 'grace'] }, graceEndsAt: { lte: now } },
          ],
        },
        orderBy: { id: 'asc' },
        take: policy.batchSize,
        select: { id: true, userId: true, status: true, endsAt: true, graceEndsAt: true },
      });
      if (due.length === 0) break;
      for (const row of due) {
        seen += 1;
        const event: SubscriptionEvent = row.status === 'active' ? 'period_ended' : 'expire';
        const cutoff =
          row.status === 'past_due' || row.status === 'grace' ? row.graceEndsAt : row.endsAt;
        try {
          const result = await this.lifecycle.apply({
            userId: row.userId,
            assignmentId: row.id,
            event,
            source: 'job',
            expectStatus: row.status as PlanAssignmentStatus,
            eventKey: `scan:${event}:${row.id}:${cutoff?.toISOString() ?? 'none'}`,
            now,
          });
          if (result.skipped || result.replayed) {
            counts.skipped += 1;
            excludedIds.push(row.id); // never revisit a row in the same run
          } else if (event === 'expire') counts.expired += 1;
          else counts.periodEnded += 1;
        } catch (error) {
          counts.failed += 1;
          excludedIds.push(row.id);
          this.logger.warn({
            msg: 'lifecycle event failed',
            event,
            error: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
      if (due.length < policy.batchSize) break;
    }
    this.logger.log({ msg: 'subscription lifecycle scan', ...counts });
    return counts;
  }
}

/** Worker handler for `billing.lifecycle-scan`. */
@Injectable()
export class LifecycleScanHandler {
  readonly definition = LIFECYCLE_SCAN_JOB;

  constructor(private readonly scanner: LifecycleScanService) {}

  async handle(): Promise<void> {
    await this.scanner.scan(new Date());
  }
}
