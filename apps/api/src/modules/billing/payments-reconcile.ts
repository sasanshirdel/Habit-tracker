import { Inject, Injectable, Logger } from '@nestjs/common';
import { isPaymentError, money, type PaymentRegistry } from '@habit/payments';
import { z } from 'zod';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';
import { releaseExpiredCouponReservations } from './coupon.service.js';
import { PaymentWebhookService, isForward } from './payment-webhooks.service.js';
import { applySettlementIn, lockPaymentIn, sameAmount } from './payment-settlement.js';
import { PAYMENT_REGISTRY } from './payments.providers.js';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service.js';

/**
 * Payment reconciliation (backlog P9-07, ADR-0078 §5): the safety net under webhooks and
 * redirects. Each run, per enabled provider:
 * 1. **Webhook retries** — events still `received` (the request died mid-processing) or `failed`
 *    (e.g. out of order) whose `next_attempt_at` is due are processed again; after
 *    `WEBHOOK_RETRY_POLICY.maxAttempts` they become `dead` (dead letter, logged as a warning).
 * 2. **Pending payments** — `payments` still `pending` past {@link RECONCILE_POLICY.pendingAfterMs}
 *    are re-checked with the adapter's server-side `getPaymentStatus`. This is what confirms a
 *    **redirect-only** gateway (Zarinpal: no webhooks — the payer may never come back from
 *    StartPay, so we call PaymentVerification ourselves) as well as a webhook that never came.
 *    Backoff 15 min × 2^n (≤ 24 h); after `maxChecks` the payment stops being checked and is
 *    counted as a mismatch. An amount mismatch is never treated as paid.
 * 3. **Retention** — terminal webhook rows (`processed`, `ignored`, `dead`) older than
 *    {@link RECONCILE_POLICY.webhookRetentionDays} are deleted (no separate purge job).
 * 4. **Coupon reservations** (P9-09, ADR-0081) — reservations that never got a payment within
 *    `COUPON_POLICY.reservationTtlMs`, or that sit behind a declined / canceled payment, are
 *    released (their place goes back to the coupon). This step runs first and whatever the
 *    provider configuration: it is one `UPDATE` pair and needs no provider.
 * With `PAYMENTS_PROVIDER=none` everywhere the run returns after step 4 without touching
 * anything else.
 * Logs one line of counts (the "reconciliation report"); never payloads.
 */
export const RECONCILE_POLICY = {
  batchSize: 100,
  /** A `received` event older than this is considered stuck. */
  stuckAfterMs: 5 * 60_000,
  /** A pending payment younger than this is left to the redirect / webhook. */
  pendingAfterMs: 15 * 60_000,
  checkBaseDelayMs: 15 * 60_000,
  checkMaxDelayMs: 24 * 3_600_000,
  maxChecks: 10,
  webhookRetentionDays: 90,
} as const;

const DAY = 86_400_000;

export function paymentCheckDelayMs(checks: number): number {
  return Math.min(
    RECONCILE_POLICY.checkBaseDelayMs * 2 ** Math.max(0, checks - 1),
    RECONCILE_POLICY.checkMaxDelayMs,
  );
}

export const PAYMENTS_RECONCILE_JOB = defineJob({
  name: 'billing.payments-reconcile',
  queue: 'system',
  schema: z.strictObject({}),
  // A retry re-runs the reconciliation; row locks, statuses and event keys keep it idempotent.
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 } },
});

/**
 * Hourly at minute 33 (UTC; ADR-0026 addendum): a minute no other job uses (analytics
 * :00/:15/:30/:45, reminders :02/:07/…/:57, lifecycle scan :13, experiments :20, idempotency purge
 * :25, reviews :40, the daily jobs at 00:10, 01:05, 23:30–23:55). After the lifecycle scan, so a
 * payment confirmed here reaches a subscription the scan already moved.
 */
export const PAYMENTS_RECONCILE_SCHEDULE = defineSchedule({
  id: 'billing.payments-reconcile-hourly',
  job: PAYMENTS_RECONCILE_JOB,
  cron: '33 * * * *',
  payload: {},
  description:
    'Retry stuck payment webhooks, re-verify pending payments, purge old webhook rows (ADR-0078).',
});

export type ReconcileCounts = Record<
  | 'webhooksRetried'
  | 'webhooksProcessed'
  | 'webhooksDead'
  | 'paymentsChecked'
  | 'paymentsSettled'
  | 'mismatches'
  | 'errors'
  | 'purged'
  | 'couponsReleased',
  number
>;

@Injectable()
export class PaymentsReconcileService {
  private readonly logger = new Logger('PaymentsReconcile');

  constructor(
    private readonly prisma: PrismaService,
    private readonly webhooks: PaymentWebhookService,
    private readonly lifecycle: SubscriptionLifecycleService,
    @Inject(PAYMENT_REGISTRY) private readonly registry: PaymentRegistry,
  ) {}

  async reconcile(now: Date = new Date()): Promise<ReconcileCounts> {
    const counts: ReconcileCounts = {
      webhooksRetried: 0,
      webhooksProcessed: 0,
      webhooksDead: 0,
      paymentsChecked: 0,
      paymentsSettled: 0,
      mismatches: 0,
      errors: 0,
      purged: 0,
      couponsReleased: 0,
    };
    // 4. (first) Coupon reservations nobody paid for give their place back (ADR-0081).
    counts.couponsReleased = await releaseExpiredCouponReservations(this.prisma, now);
    if (!this.registry.config.anyEnabled) {
      if (counts.couponsReleased > 0) {
        this.logger.log({ msg: 'payments reconciliation', ...counts });
      }
      return counts; // `none`: nothing else to do.
    }
    const providers = this.enabledProviders();

    // 1. Webhook retries.
    const stuckBefore = new Date(now.getTime() - RECONCILE_POLICY.stuckAfterMs);
    const due = await this.prisma.paymentWebhookEvent.findMany({
      where: {
        provider: { in: providers },
        OR: [
          { status: 'failed', nextAttemptAt: { lte: now } },
          { status: 'received', receivedAt: { lte: stuckBefore } },
        ],
      },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      take: RECONCILE_POLICY.batchSize,
      select: { id: true },
    });
    for (const { id } of due) {
      counts.webhooksRetried += 1;
      try {
        const outcome = await this.webhooks.process(id, now);
        if (outcome === 'processed' || outcome === 'ignored') counts.webhooksProcessed += 1;
        if (outcome === 'dead') counts.webhooksDead += 1;
      } catch {
        counts.errors += 1;
      }
    }

    // 2. Pending payments (redirect-only gateways and missing webhooks).
    const pendingBefore = new Date(now.getTime() - RECONCILE_POLICY.pendingAfterMs);
    const pending = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM payments
      WHERE status = 'pending' AND provider = ANY(${providers}::text[])
        AND created_at <= ${pendingBefore}
        AND (next_check_at IS NULL OR next_check_at <= ${now})
        AND check_attempts < ${RECONCILE_POLICY.maxChecks}
      ORDER BY created_at, id
      LIMIT ${RECONCILE_POLICY.batchSize}`;
    for (const { id } of pending) {
      counts.paymentsChecked += 1;
      try {
        const result = await this.checkPayment(id, now);
        if (result === 'settled') counts.paymentsSettled += 1;
        if (result === 'mismatch' || result === 'exhausted') counts.mismatches += 1;
      } catch {
        // E.g. the lifecycle refused the transition: the check rolled back, so count the attempt
        // here and back off — a payment never loops every hour forever.
        counts.errors += 1;
        await this.prisma.payment
          .updateMany({
            where: { id, status: 'pending' },
            data: {
              checkAttempts: { increment: 1 },
              nextCheckAt: new Date(now.getTime() + RECONCILE_POLICY.checkMaxDelayMs),
              failureCode: 'reconcile_error',
            },
          })
          .catch(() => undefined);
      }
    }

    // 3. Retention of terminal webhook rows.
    const purged = await this.prisma.paymentWebhookEvent.deleteMany({
      where: {
        status: { in: ['processed', 'ignored', 'dead'] },
        receivedAt: { lt: new Date(now.getTime() - RECONCILE_POLICY.webhookRetentionDays * DAY) },
      },
    });
    counts.purged = purged.count;

    this.logger.log({ msg: 'payments reconciliation', ...counts });
    if (counts.webhooksDead > 0 || counts.mismatches > 0) {
      this.logger.warn({
        msg: 'payments reconciliation needs attention',
        webhooksDead: counts.webhooksDead,
        mismatches: counts.mismatches,
      });
    }
    return counts;
  }

  /** Provider ids that are configured, enabled, and can be asked for a status. */
  private enabledProviders(): string[] {
    const ids = new Set<string>([
      this.registry.config.provider,
      ...Object.values(this.registry.config.routes),
    ]);
    return [...ids].filter((id) => id !== 'none' && this.registry.byProvider(id)?.enabled === true);
  }

  private async checkPayment(
    id: string,
    now: Date,
  ): Promise<'settled' | 'unchanged' | 'mismatch' | 'exhausted'> {
    const head = await this.prisma.payment.findUnique({
      where: { id },
      select: { provider: true, providerRef: true, amountMinor: true, currency: true },
    });
    const gateway = head ? this.registry.byProvider(head.provider) : undefined;
    if (!head || !gateway) return 'unchanged';
    let remote: Awaited<ReturnType<typeof gateway.getPaymentStatus>> | null = null;
    let remoteError: string | null = null;
    let mismatch = false;
    try {
      // Server-side lookup — the only thing that confirms a redirect payment (never the browser).
      // The recorded amount goes with it: Zarinpal confirms (verifies) only with the amount
      // (P9-05, ADR-0079), and refuses a different one (`amount_mismatch`).
      remote = await gateway.getPaymentStatus({
        providerRef: head.providerRef,
        expectedAmount: money(Number(head.amountMinor), head.currency),
      });
    } catch (error) {
      mismatch = isPaymentError(error) && error.details?.reason === 'amount_mismatch';
      remoteError = isPaymentError(error) ? error.code : 'unexpected';
    }
    return this.prisma.$transaction(async (tx) => {
      const row = await lockPaymentIn(tx, id);
      if (!row || row.status !== 'pending') return 'unchanged';
      const checks = row.check_attempts + 1;
      const backoff = async (failureCode: string | null) => {
        const exhausted = checks >= RECONCILE_POLICY.maxChecks;
        await tx.payment.update({
          where: { id },
          data: {
            checkAttempts: checks,
            nextCheckAt: exhausted ? null : new Date(now.getTime() + paymentCheckDelayMs(checks)),
            ...(failureCode === null ? {} : { failureCode }),
          },
        });
        return exhausted;
      };
      if (mismatch || (remote !== null && !sameAmount(row, remote))) {
        // Never paid, and never checked again: `check_attempts` jumps to the limit so the next
        // run skips it (a null `next_check_at` alone would make it due again).
        await stopChecksForMismatchIn(tx, id);
        this.logger.warn({ msg: 'payment amount mismatch', paymentId: id, provider: row.provider });
        return 'mismatch';
      }
      if (remote === null) {
        return (await backoff((remoteError ?? 'unexpected').toLowerCase().slice(0, 64)))
          ? 'exhausted'
          : 'unchanged';
      }
      const status = remote.status;
      if (status === 'pending' || !isForward('pending', status)) {
        return (await backoff(null)) ? 'exhausted' : 'unchanged';
      }
      await applySettlementIn(tx, this.lifecycle, row, remote, now, { checkAttempts: checks });
      return 'settled';
    });
  }
}

/**
 * Dead-letters a payment whose provider amount differs from ours (reconciliation and return
 * callback alike): status untouched (never paid), `failure_code = amount_mismatch`, and no
 * further checks. Reported by the reconciliation's warning; a human resolves it (ROADMAP #69).
 */
export async function stopChecksForMismatchIn(tx: DatabaseTransaction, id: string): Promise<void> {
  await tx.payment.update({
    where: { id },
    data: {
      checkAttempts: RECONCILE_POLICY.maxChecks,
      nextCheckAt: null,
      failureCode: 'amount_mismatch',
    },
  });
}

/** Worker handler for `billing.payments-reconcile`. */
@Injectable()
export class PaymentsReconcileHandler {
  readonly definition = PAYMENTS_RECONCILE_JOB;

  constructor(private readonly reconciler: PaymentsReconcileService) {}

  async handle(): Promise<void> {
    await this.reconciler.reconcile(new Date());
  }
}
