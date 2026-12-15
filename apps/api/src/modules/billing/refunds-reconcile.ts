import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { isPaymentError, type PaymentRegistry, type RefundLookup } from '@habit/payments';
import { z } from 'zod';
import { PrismaService } from '../../database/index.js';
import { defineJob } from '../../queue/job-definition.js';
import { defineSchedule } from '../../queue/job-schedule.js';
import { PaymentWebhookService } from './payment-webhooks.service.js';
import { PAYMENT_REGISTRY } from './payments.providers.js';

/**
 * The stuck-refund sweep (backlog P9-10 part 2, piece C, ADR-0103). Refunds are settled by signed
 * webhooks (ADR-0101 §5); this job is the safety net for the two ways that can fail:
 * - the create call never answered (an outage or a lost answer): the row stays `requested`, held,
 *   without a provider refund id;
 * - the provider took the refund but its webhook never arrived: the row stays `pending`.
 *
 * Each run, under one advisory lock (a second worker replica skips the run), for at most
 * {@link REFUND_RECONCILE_POLICY.batchSize} refunds in `requested` / `pending` older than
 * `stuckAfterMs`, oldest-checked first, not flagged for review, of an enabled provider with
 * refunds:
 * 1. **Look it up** with the adapter's read-only `retrieveRefund` (by provider id when we have
 *    it, else by our idempotency key in the provider's metadata). Never re-sends anything.
 * 2. **Found** → the provider's answer is stored as a `refund.updated` event in
 *    `payment_webhook_events` (event id `habit-reconcile:<refund>:<status>`, so a run repeats
 *    nothing) and applied by {@link PaymentWebhookService.process} — the very code path a signed
 *    webhook takes: refund status forward only, payment refunded amount / status, the lifecycle
 *    `refund` with the event key a full `charge.refunded` uses. Whatever comes first (webhook or
 *    sweep) applies; the other is `stale_status`, so every effect happens exactly once. A refund
 *    whose amount or key disagrees with ours, or whose settlement is dead-lettered, is flagged.
 * 3. **Not found**, younger than `notFoundAfterMs` (24 h): left alone (the provider may still be
 *    answering a retry). Older: a `requested` row with no provider id is marked `failed`
 *    (`reconcile_not_found`, hold released) **only when the provider listed every refund of the
 *    payment, none carries our key and none made elsewhere could be ours** (same amount, unknown
 *    to the ledger); anything less certain — or a refund the provider once gave us an id for — is
 *    flagged for review (`review_required_at` / `review_reason`): the amount stays held and a
 *    person decides (ROADMAP decision #93).
 * With `PAYMENTS_PROVIDER=none` everywhere the run returns at once. Logs one line of counts and
 * a warning when anything needs a person; never payloads.
 */
export const REFUND_RECONCILE_POLICY = {
  batchSize: 50,
  /** A refund younger than this is left to the API answer and the webhooks. */
  stuckAfterMs: 30 * 60_000,
  /** Stripe forgets idempotency keys after 24 h: a refund still not found is decided then. */
  notFoundAfterMs: 24 * 3_600_000,
  /** Wall-clock budget of one run; refunds not reached are taken first next run. */
  runBudgetMs: 4 * 60_000,
  /** How long the run may hold its advisory lock (the budget plus one slow call). */
  lockTimeoutMs: 6 * 60_000,
} as const;

/** The advisory lock name (hashed with `hashtextextended`, transaction-scoped). */
export const REFUND_RECONCILE_LOCK_NAME = 'billing.refunds-reconcile';

export const REFUND_REVIEW_REASONS = [
  /** Not found after 24 h, and the provider's answer did not prove it was never created. */
  'not_found_uncertain',
  /** The provider gave us its id, but no longer knows it. */
  'not_found_by_id',
  /** The provider's refund has another amount or currency than ours. */
  'amount_mismatch',
  /** The provider's refund carries another key of ours. */
  'refund_mismatch',
  /** Applying the provider's answer was dead-lettered (see the webhook event). */
  'dead_letter',
  /** The lookup kept failing with a non-retryable error past 24 h. */
  'lookup_failed',
] as const;
export type RefundReviewReason = (typeof REFUND_REVIEW_REASONS)[number];

export const REFUNDS_RECONCILE_JOB = defineJob({
  name: 'billing.refunds-reconcile',
  queue: 'system',
  schema: z.strictObject({}),
  // A retry re-runs the sweep; event ids, row locks and forward-only statuses keep it idempotent.
  options: { attempts: 3, backoff: { type: 'exponential' as const, delay: 60_000 } },
});

/**
 * Every 15 minutes at minutes 8, 23, 38 and 53 (UTC; ADR-0026 addendum): minutes no other job
 * uses (analytics :00/:15/:30/:45, reminders :02/:07/…/:57, lifecycle scan :13, experiments :20,
 * idempotency purge :25, payments reconciliation :33, reviews :40, the daily jobs at 00:10,
 * 01:05, 23:30–23:55). With the 30-minute threshold a stuck refund is first looked up 30–45
 * minutes after it was requested.
 */
export const REFUNDS_RECONCILE_SCHEDULE = defineSchedule({
  id: 'billing.refunds-reconcile-15m',
  job: REFUNDS_RECONCILE_JOB,
  cron: '8-53/15 * * * *',
  payload: {},
  description:
    'Look up refunds stuck in requested / pending at the provider and settle them like a webhook (ADR-0103).',
});

export type RefundReconcileCounts = Record<
  'checked' | 'settled' | 'advanced' | 'unchanged' | 'waiting' | 'released' | 'review' | 'errors',
  number
> & { readonly locked: boolean };

type Outcome = Exclude<keyof RefundReconcileCounts, 'checked' | 'locked'>;

interface StuckRefund {
  id: string;
  payment_id: string;
  provider: string;
  provider_refund_ref: string | null;
  amount_minor: bigint;
  currency: string;
  status: string;
  idempotency_key: string;
  created_at: Date;
  provider_ref: string;
  purpose: string;
}

@Injectable()
export class RefundsReconcileService {
  private readonly logger = new Logger('RefundsReconcile');

  constructor(
    private readonly prisma: PrismaService,
    private readonly webhooks: PaymentWebhookService,
    @Inject(PAYMENT_REGISTRY) private readonly registry: PaymentRegistry,
  ) {}

  async reconcile(now: Date = new Date()): Promise<RefundReconcileCounts> {
    const counts = {
      checked: 0,
      settled: 0,
      advanced: 0,
      unchanged: 0,
      waiting: 0,
      released: 0,
      review: 0,
      errors: 0,
    };
    const providers = this.refundProviders();
    if (providers.length === 0) return { ...counts, locked: false };
    // One instance at a time: the lock is held by this transaction for the whole run; the work
    // itself commits in its own short transactions (the lookups are HTTP calls).
    const ran = await this.prisma.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${REFUND_RECONCILE_LOCK_NAME}, 0))
            AS locked`;
        if (rows[0]?.locked !== true) return false;
        await this.sweep(providers, now, counts);
        return true;
      },
      { timeout: REFUND_RECONCILE_POLICY.lockTimeoutMs, maxWait: 10_000 },
    );
    if (!ran) {
      this.logger.log({ msg: 'refund reconciliation skipped: another run holds the lock' });
      return { ...counts, locked: true };
    }
    if (counts.checked > 0) this.logger.log({ msg: 'refund reconciliation', ...counts });
    if (counts.review > 0 || counts.errors > 0) {
      this.logger.warn({
        msg: 'refund reconciliation needs attention',
        review: counts.review,
        errors: counts.errors,
      });
    }
    return { ...counts, locked: false };
  }

  /** Enabled providers that can be asked about refunds. */
  private refundProviders(): string[] {
    if (!this.registry.config.anyEnabled) return [];
    const ids = new Set<string>([
      this.registry.config.provider,
      ...Object.values(this.registry.config.routes),
    ]);
    return [...ids].filter((id) => {
      const gateway = id === 'none' ? undefined : this.registry.byProvider(id);
      return gateway?.enabled === true && gateway.supports('refund_full');
    });
  }

  private async sweep(
    providers: string[],
    now: Date,
    counts: Omit<RefundReconcileCounts, 'locked'>,
  ): Promise<void> {
    const stuckBefore = new Date(now.getTime() - REFUND_RECONCILE_POLICY.stuckAfterMs);
    const rows = await this.prisma.$queryRaw<StuckRefund[]>`
      SELECT r.id, r.payment_id, r.provider, r.provider_refund_ref, r.amount_minor, r.currency,
             r.status, r.idempotency_key, r.created_at, p.provider_ref, p.purpose
      FROM payment_refunds r JOIN payments p ON p.id = r.payment_id
      WHERE r.status IN ('requested', 'pending') AND r.review_required_at IS NULL
        AND r.provider = ANY(${providers}::text[]) AND r.created_at <= ${stuckBefore}
      ORDER BY COALESCE(r.reconcile_checked_at, r.created_at), r.id
      LIMIT ${REFUND_RECONCILE_POLICY.batchSize}`;
    const deadline = Date.now() + REFUND_RECONCILE_POLICY.runBudgetMs;
    for (const row of rows) {
      if (Date.now() > deadline) break;
      counts.checked += 1;
      let outcome: Outcome;
      try {
        outcome = await this.check(row, now);
      } catch (error) {
        outcome = 'errors';
        this.logger.warn({
          msg: 'refund reconciliation error',
          refundId: row.id,
          code: isPaymentError(error) ? error.code : 'unexpected',
        });
      }
      counts[outcome] += 1;
      await this.prisma.$executeRaw`
        UPDATE payment_refunds SET reconcile_checked_at = ${now} WHERE id = ${row.id}::uuid`.catch(
        () => undefined,
      );
    }
  }

  private async check(row: StuckRefund, now: Date): Promise<Outcome> {
    const gateway = this.registry.byProvider(row.provider);
    if (!gateway) return 'unchanged';
    const age = now.getTime() - row.created_at.getTime();
    const decided = age >= REFUND_RECONCILE_POLICY.notFoundAfterMs;
    let lookup: RefundLookup;
    try {
      lookup = await gateway.retrieveRefund({
        providerRef: row.provider_ref,
        refundRef: row.provider_refund_ref,
        idempotencyKey: row.idempotency_key,
      });
    } catch (error) {
      // Outages are retried next run; a permanent refusal past 24 h goes to a person.
      if (decided && isPaymentError(error) && !error.retryable) {
        return this.flag(row, 'lookup_failed', now);
      }
      throw error;
    }
    if (lookup.found) {
      const refund = lookup.refund;
      if (
        refund.amount.amountMinor !== Number(row.amount_minor) ||
        refund.amount.currency !== row.currency
      ) {
        return this.flag(row, 'amount_mismatch', now);
      }
      if (refund.refundKey !== null && refund.refundKey !== row.idempotency_key) {
        return this.flag(row, 'refund_mismatch', now);
      }
      return this.apply(row, lookup, now);
    }
    if (!decided) return 'waiting';
    if (row.provider_refund_ref !== null) return this.flag(row, 'not_found_by_id', now);
    if (row.status === 'requested' && (await this.neverCreated(row, lookup))) {
      return this.release(row, now);
    }
    return this.flag(row, 'not_found_uncertain', now);
  }

  /**
   * Certain the provider never created it: every refund of the payment was read, none carries
   * our key, and none made elsewhere (no key) has our amount without being in our ledger.
   */
  private async neverCreated(
    row: StuckRefund,
    lookup: Extract<RefundLookup, { found: false }>,
  ): Promise<boolean> {
    if (!lookup.exhaustive) return false;
    const lookalikes = lookup.unkeyed
      .filter((r) => r.amount.amountMinor === Number(row.amount_minor))
      .map((r) => r.refundRef);
    if (lookalikes.length === 0) return true;
    const known = await this.prisma.$queryRaw<{ ref: string }[]>`
      SELECT provider_refund_ref AS ref FROM payment_refunds
      WHERE provider = ${row.provider} AND provider_refund_ref = ANY(${lookalikes}::text[])`;
    return known.length === lookalikes.length;
  }

  /** Found: stored as a `refund.updated` event and applied by the webhook path itself. */
  private async apply(
    row: StuckRefund,
    lookup: Extract<RefundLookup, { found: true }>,
    now: Date,
  ): Promise<Outcome> {
    const refund = lookup.refund;
    const eventId = `habit-reconcile:${refund.refundRef}:${refund.status}`.slice(0, 255);
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
          source: 'refunds-reconcile',
          provider: lookup.provider,
          paymentRef: lookup.paymentRef,
          refund,
        }),
        'utf8',
      )
      .digest('hex');
    const inserted = await this.prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO payment_webhook_events (
        id, provider, provider_event_id, provider_ref, kind, purpose, amount_minor, currency,
        payload_sha256, status, occurred_at, received_at, next_attempt_at, related_refs,
        refund_ref, refund_status, refund_key
      ) VALUES (
        ${randomUUID()}::uuid, ${row.provider}, ${eventId}, ${lookup.paymentRef}, 'refund.updated',
        ${row.purpose}, ${BigInt(refund.amount.amountMinor)}, ${refund.amount.currency}, ${digest},
        'received', ${now}, ${now}, ${now}, ${[]}::text[],
        ${refund.refundRef}, ${refund.status}, ${refund.refundKey}
      )
      ON CONFLICT (provider, provider_event_id) DO NOTHING
      RETURNING id`;
    let id = inserted[0]?.id;
    if (id === undefined) {
      // The same answer was stored by an earlier run: process it again if it is still due
      // (a no-op when it already ran; the payments reconciliation retries it too).
      const existing = await this.prisma.paymentWebhookEvent.findUnique({
        where: { provider_providerEventId: { provider: row.provider, providerEventId: eventId } },
        select: { id: true },
      });
      if (!existing) return 'errors';
      id = existing.id;
    }
    const outcome = await this.webhooks.process(id, now);
    if (outcome === 'processed') return refund.status === 'pending' ? 'advanced' : 'settled';
    if (outcome === 'dead') return this.flag(row, 'dead_letter', now);
    if (outcome === 'failed') return 'errors';
    return 'unchanged'; // `ignored` (the webhook was first) or `skipped` (already processed)
  }

  /** Not found, certainly never created: failed, hold released (no provider call, no webhook). */
  private async release(row: StuckRefund, now: Date): Promise<Outcome> {
    const changed = await this.prisma.$transaction(async (tx) => {
      // The payment's row lock orders this after any refund hold of the same payment.
      await tx.$queryRaw`SELECT id FROM payments WHERE id = ${row.payment_id}::uuid FOR UPDATE`;
      return tx.$executeRaw`
        UPDATE payment_refunds SET status = 'failed', failure_code = 'reconcile_not_found',
          settled_at = ${now}, updated_at = ${now}, reconcile_checked_at = ${now}
        WHERE id = ${row.id}::uuid AND status = 'requested' AND provider_refund_ref IS NULL`;
    });
    if (changed === 0) return 'unchanged';
    this.logger.warn({ msg: 'refund never reached the provider: released', refundId: row.id });
    return 'released';
  }

  /** A person decides: the amount stays held and the sweep stops looking at the refund. */
  private async flag(row: StuckRefund, reason: RefundReviewReason, now: Date): Promise<Outcome> {
    const changed = await this.prisma.$executeRaw`
      UPDATE payment_refunds SET review_required_at = ${now}, review_reason = ${reason},
        reconcile_checked_at = ${now}
      WHERE id = ${row.id}::uuid AND status IN ('requested', 'pending')
        AND review_required_at IS NULL`;
    if (changed === 0) return 'unchanged';
    this.logger.warn({ msg: 'refund needs review', refundId: row.id, reason });
    return 'review';
  }
}

/** Worker handler for `billing.refunds-reconcile`. */
@Injectable()
export class RefundsReconcileHandler {
  readonly definition = REFUNDS_RECONCILE_JOB;

  constructor(private readonly reconciler: RefundsReconcileService) {}

  async handle(): Promise<void> {
    await this.reconciler.reconcile(new Date());
  }
}
