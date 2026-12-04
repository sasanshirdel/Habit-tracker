import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  isPaymentError,
  type PaymentPurpose,
  type PaymentRegistry,
  type PaymentStatus,
} from '@habit/payments';
import type { SubscriptionEvent } from '@habit/shared-types';
import { z } from 'zod';
import { PrismaService } from '../../database/index.js';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';
import { PaymentWebhookService, isForward } from './payment-webhooks.service.js';
import { PAYMENT_REGISTRY, lifecycleInputForPayment } from './payments.providers.js';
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
 * With `PAYMENTS_PROVIDER=none` everywhere the run returns before touching the database.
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
  | 'purged',
  number
>;

interface PendingRow {
  id: string;
  user_id: string;
  provider: string;
  provider_ref: string;
  purpose: string;
  plan_key: string | null;
  amount_minor: bigint;
  currency: string;
  status: string;
  check_attempts: number;
  period_ends_at: Date | null;
}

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
    };
    if (!this.registry.config.anyEnabled) return counts; // `none`: a cheap no-op.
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
      select: { provider: true, providerRef: true },
    });
    const gateway = head ? this.registry.byProvider(head.provider) : undefined;
    if (!head || !gateway) return 'unchanged';
    let remote: Awaited<ReturnType<typeof gateway.getPaymentStatus>> | null = null;
    let remoteError: string | null = null;
    try {
      // Server-side lookup — the only thing that confirms a redirect payment (never the browser).
      remote = await gateway.getPaymentStatus({ providerRef: head.providerRef });
    } catch (error) {
      remoteError = isPaymentError(error) ? error.code : 'unexpected';
    }
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<PendingRow[]>`
        SELECT id, user_id, provider, provider_ref, purpose, plan_key, amount_minor, currency,
               status, check_attempts, period_ends_at
        FROM payments WHERE id = ${id}::uuid FOR UPDATE`;
      const row = rows[0];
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
      if (remote === null) {
        return (await backoff((remoteError ?? 'unexpected').toLowerCase().slice(0, 64)))
          ? 'exhausted'
          : 'unchanged';
      }
      if (
        BigInt(remote.amount.amountMinor) !== row.amount_minor ||
        remote.amount.currency !== row.currency
      ) {
        await tx.payment.update({
          where: { id },
          data: { checkAttempts: checks, nextCheckAt: null, failureCode: 'amount_mismatch' },
        });
        this.logger.warn({ msg: 'payment amount mismatch', paymentId: id, provider: row.provider });
        return 'mismatch';
      }
      const status = remote.status;
      if (status === 'pending' || !isForward('pending', status)) {
        return (await backoff(null)) ? 'exhausted' : 'unchanged';
      }
      await tx.payment.update({
        where: { id },
        data: {
          status,
          checkAttempts: checks,
          nextCheckAt: null,
          settledAt: now,
          refundedMinor: BigInt(remote.refunded.amountMinor),
          failureCode: remote.failureCode?.slice(0, 64) ?? null,
        },
      });
      const purpose = row.purpose as PaymentPurpose;
      const input = lifecycleInputForPayment(
        {
          source: 'payment',
          status: status as PaymentStatus,
          purpose,
          provider: row.provider,
          ref: row.provider_ref,
        },
        status === 'succeeded'
          ? purpose === 'initial'
            ? row.period_ends_at
            : (row.period_ends_at ?? undefined)
          : undefined,
      );
      if (input !== null) {
        await this.lifecycle.applyIn(tx, {
          userId: row.user_id,
          event: input.event as SubscriptionEvent,
          eventKey: input.eventKey,
          source: input.source,
          ...(input.periodEnd === undefined ? {} : { periodEnd: input.periodEnd }),
          ...(row.plan_key ? { planKey: row.plan_key } : {}),
          now,
        });
      }
      return 'settled';
    });
  }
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
