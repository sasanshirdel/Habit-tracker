import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  isPaymentError,
  PROVIDER_REFUND_STATUSES,
  type PaymentGateway,
  type PaymentRegistry,
  type PaymentStatus,
  type PaymentWebhookEvent,
  type PaymentWebhookKind,
  type PaymentPurpose,
} from '@habit/payments';
import type { SubscriptionEvent } from '@habit/shared-types';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { settleCouponForPaymentIn } from './coupon.service.js';
import { isRefundTransition, type RefundStatus } from './payment-refunds.service.js';
import { PAYMENT_REGISTRY, lifecycleInputForPayment } from './payments.providers.js';
import { SubscriptionTransitionError } from './subscription-lifecycle.js';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service.js';

/**
 * Payment webhooks (backlog P9-07, ADR-0078): receive → verify → dedupe → process.
 *
 * 1. **Provider gate**: the provider id must be one the registry has *configured* and whose
 *    adapter is enabled and declares `webhooks`; anything else (unknown id, `none`, a
 *    redirect-only gateway such as Zarinpal) is {@link WebhookRejected} `not_found` (404) and
 *    nothing is read or written.
 * 2. **Signature** over the raw body (`gateway.parseWebhook` verifies before it parses):
 *    rejection is `unauthorized` (401) with no detail, nothing written.
 * 3. **Dedupe**: `INSERT … ON CONFLICT (provider, provider_event_id) DO NOTHING`. A duplicate
 *    delivery returns `duplicate` (200) and is never processed again.
 * 4. **Process** in one transaction: lock the event row, resolve the payment by
 *    `(provider, provider_ref)` (locked `FOR UPDATE`), move its status forward only, and apply the
 *    lifecycle event through `lifecycleInputForPayment` (event-key idempotent, ADR-0076).
 *    Out-of-order events that the lifecycle refuses (a refund before the activation) are
 *    `failed` with a retry time; `billing.payments-reconcile` retries them with backoff and
 *    dead-letters them after {@link WEBHOOK_RETRY_POLICY.maxAttempts}.
 *
 * Subscription providers (P9-06, ADR-0080 §5 — Stripe) add, all inside the same transaction:
 * - **resolution** beyond `(provider, provider_ref)`: the event's `related_refs` (in
 *   `payments.provider_ref` or `payment_ref_aliases`), then — for an initial payment — our own
 *   idempotency key echoed back in provider metadata (`payment_key`);
 * - a **subscription mapping** (`payment_subscriptions`) written when an initial payment with a
 *   provider subscription succeeds; a **renewal** event that names only the subscription gets
 *   its own `payments` row (purpose `renewal`) if its amount and currency equal the mapping's;
 * - **subscription-level** events (`subscription.canceled` / `.resumed` / `.ended`) that match
 *   no payment are applied to the mapping's user, unless older than the newest event already
 *   applied (`stale_event`: Stripe does not deliver in order);
 * - **state-aware lifecycle**: a renewal paid while `past_due` is a `recover`; a failed renewal,
 *   a cancel, resume or end that the current state makes meaningless is recorded and ignored
 *   (`lifecycle_<reason>`), while "no subscription yet" is retried (the activation may still be
 *   on its way);
 * - verified events of kind `event.ignored` are stored as `ignored` (with the adapter's reason)
 *   and never processed.
 *
 * Refunds (P9-10, ADR-0101): `refund.updated` carries the provider refund (id, status, our
 * refund key) and is applied in {@link PaymentWebhookService.applyRefundEvent}: the refund row
 * (ours, found by provider id or key, or a new `provider`-origin row for a refund made at the
 * provider) moves forward only, then the payment's refunded amount and status follow; when the
 * whole payment is refunded the lifecycle `refund` applies with the same event key a full
 * `charge.refunded` uses, so it happens once whichever event comes first.
 *
 * Never logs bodies or headers: ids, kinds, statuses and codes only.
 */
export const WEBHOOK_RETRY_POLICY = {
  maxAttempts: 6,
  /** Backoff after the n-th failed attempt: base × 4^(n-1), capped. 5 min, 20 min, 80 min… */
  baseDelayMs: 5 * 60_000,
  maxDelayMs: 24 * 3_600_000,
} as const;

export function webhookRetryDelayMs(attempts: number): number {
  const n = Math.max(1, attempts);
  return Math.min(WEBHOOK_RETRY_POLICY.baseDelayMs * 4 ** (n - 1), WEBHOOK_RETRY_POLICY.maxDelayMs);
}

export type WebhookRejectReason = 'not_found' | 'unauthorized' | 'invalid_payload' | 'unavailable';

/** A webhook we refuse before writing anything. Carries a reason code only. */
export class WebhookRejected extends Error {
  override readonly name = 'WebhookRejected';
  constructor(readonly reason: WebhookRejectReason) {
    super(`Webhook rejected: ${reason}`);
  }
}

export type WebhookReceiveOutcome = 'processed' | 'ignored' | 'failed' | 'dead' | 'duplicate';

export type WebhookProcessOutcome = Exclude<WebhookReceiveOutcome, 'duplicate'> | 'skipped';

/** How a webhook kind moves a payment's status (forward only; `null` = no payment change). */
const STATUS_OF_KIND: Readonly<Partial<Record<PaymentWebhookKind, PaymentStatus>>> = {
  'payment.succeeded': 'succeeded',
  'payment.declined': 'declined',
  'payment.canceled': 'canceled',
  'payment.refunded': 'refunded',
  'payment.pending': 'pending',
};

/** Rank for "forward only": a late `pending` never undoes a success, nothing undoes a refund. */
const STATUS_RANK: Readonly<Record<PaymentStatus, number>> = {
  pending: 0,
  declined: 1,
  canceled: 1,
  succeeded: 2,
  partially_refunded: 3,
  refunded: 4,
};

export function isForward(from: PaymentStatus, to: PaymentStatus): boolean {
  if (from === to) return false;
  // A declined / canceled payment can still turn out paid (late bank answer), never the reverse.
  return STATUS_RANK[to] > STATUS_RANK[from];
}

interface LockedPayment {
  id: string;
  user_id: string;
  status: string;
  purpose: string;
  plan_key: string | null;
  amount_minor: bigint;
  currency: string;
  period_ends_at: Date | null;
}

/** P9-10: a refund event's context, validated for storage. */
function refundContext(event: PaymentWebhookEvent): {
  refundRef: string | null;
  refundStatus: string | null;
  refundKey: string | null;
} {
  const r = event.kind === 'refund.updated' ? event.refund : undefined;
  if (!r) return { refundRef: null, refundStatus: null, refundKey: null };
  return {
    refundRef: REF_TEXT.test(r.refundRef) ? r.refundRef : null,
    refundStatus: (PROVIDER_REFUND_STATUSES as readonly string[]).includes(r.status)
      ? r.status
      : null,
    refundKey:
      typeof r.refundKey === 'string' && PAYMENT_KEY_TEXT.test(r.refundKey) ? r.refundKey : null,
  };
}

interface LockedEvent {
  id: string;
  provider: string;
  provider_event_id: string;
  provider_ref: string;
  kind: string;
  purpose: string;
  amount_minor: bigint | null;
  currency: string | null;
  status: string;
  attempts: number;
  subscription_ref: string | null;
  customer_ref: string | null;
  payment_key: string | null;
  related_refs: string[];
  period_ends_at: Date | null;
  occurred_at: Date;
  refund_ref: string | null;
  refund_status: string | null;
  refund_key: string | null;
}

interface LockedRefund {
  id: string;
  payment_id: string;
  provider_refund_ref: string | null;
  amount_minor: bigint;
  status: string;
}

interface LockedSubscription {
  id: string;
  user_id: string;
  status: string;
  plan_key: string | null;
  amount_minor: bigint;
  currency: string;
  last_event_at: Date | null;
}

/** Kinds that concern the provider subscription rather than one payment (P9-06). */
const SUBSCRIPTION_KINDS: ReadonlySet<string> = new Set([
  'subscription.canceled',
  'subscription.resumed',
  'subscription.ended',
]);

/** Kinds that move money for one payment (a renewal row may be created for them, P9-06). */
const PAYMENT_KINDS: ReadonlySet<string> = new Set([
  'payment.succeeded',
  'payment.declined',
  'payment.pending',
  'payment.canceled',
  'payment.refunded',
  'subscription.renewed',
  'subscription.renewal_failed',
]);

const REF_TEXT = /^[A-Za-z0-9._:-]{1,256}$/;
const PAYMENT_KEY_TEXT = /^[A-Za-z0-9._:-]{8,128}$/;

/** The optional subscription-provider context of an event, validated for storage (P9-06). */
function eventContext(event: PaymentWebhookEvent): {
  subscriptionRef: string | null;
  customerRef: string | null;
  paymentKey: string | null;
  relatedRefs: string[];
  periodEndsAt: Date | null;
} {
  const ref = (value: string | null | undefined) =>
    typeof value === 'string' && REF_TEXT.test(value) ? value : null;
  const periodEnd = event.periodEnd ? new Date(event.periodEnd) : null;
  return {
    subscriptionRef: ref(event.subscriptionRef),
    customerRef: ref(event.customerRef),
    paymentKey:
      typeof event.paymentKey === 'string' && PAYMENT_KEY_TEXT.test(event.paymentKey)
        ? event.paymentKey
        : null,
    relatedRefs: [
      ...new Set(
        (event.relatedRefs ?? []).filter((r) => REF_TEXT.test(r) && r !== event.providerRef),
      ),
    ].slice(0, 8),
    periodEndsAt: periodEnd && !Number.isNaN(periodEnd.getTime()) ? periodEnd : null,
  };
}

/** A processing step that should not commit: rolled back, then recorded on the event row. */
class ProcessFailure extends Error {
  constructor(
    readonly code: string,
    readonly terminal: boolean,
  ) {
    super(code);
  }
}

@Injectable()
export class PaymentWebhookService {
  private readonly logger = new Logger('PaymentWebhooks');

  constructor(
    private readonly prisma: PrismaService,
    private readonly lifecycle: SubscriptionLifecycleService,
    @Inject(PAYMENT_REGISTRY) private readonly registry: PaymentRegistry,
  ) {}

  /** The gateway for a webhook route's `:provider`, or `null` (→ 404). */
  webhookGateway(provider: string): PaymentGateway | null {
    if (!/^[a-z][a-z0-9_-]{0,31}$/.test(provider) || provider === 'none') return null;
    const configured =
      provider === this.registry.config.provider ||
      Object.values(this.registry.config.routes).includes(provider as never);
    if (!configured) return null;
    const gateway = this.registry.byProvider(provider);
    if (!gateway?.enabled || !gateway.supports('webhooks')) return null;
    return gateway;
  }

  async receive(
    provider: string,
    rawBody: string,
    headers: Readonly<Record<string, string | undefined>>,
    now: Date = new Date(),
  ): Promise<WebhookReceiveOutcome> {
    const gateway = this.webhookGateway(provider);
    if (!gateway) throw new WebhookRejected('not_found');
    let event: PaymentWebhookEvent;
    try {
      event = await gateway.parseWebhook({ rawBody, headers });
    } catch (error) {
      if (isPaymentError(error) && error.code === 'WEBHOOK_INVALID_PAYLOAD') {
        throw new WebhookRejected('invalid_payload');
      }
      if (isPaymentError(error) && error.code === 'PAYMENT_PROVIDER_UNAVAILABLE') {
        // The signature was fine but a lookup the adapter needs failed (P9-06: Stripe refund →
        // invoice). Nothing stored; the provider retries the delivery.
        this.logger.warn({ msg: 'payment webhook deferred', provider, code: error.code });
        throw new WebhookRejected('unavailable');
      }
      // Signature failures and anything unexpected while verifying: one answer, no detail.
      this.logger.warn({
        msg: 'payment webhook rejected',
        provider,
        code: isPaymentError(error) ? error.code : 'unexpected',
      });
      throw new WebhookRejected('unauthorized');
    }
    if (event.provider !== provider) throw new WebhookRejected('unauthorized');
    const occurredAt = new Date(event.occurredAt);
    if (
      event.eventId.length === 0 ||
      event.eventId.length > 255 ||
      event.providerRef.length === 0 ||
      event.providerRef.length > 256 ||
      Number.isNaN(occurredAt.getTime())
    ) {
      throw new WebhookRejected('invalid_payload');
    }

    const ctx = eventContext(event);
    const refund = refundContext(event);
    // A verified event the adapter deliberately does not act on (P9-06): stored as `ignored`.
    const ignored = event.kind === 'event.ignored';
    const ignoredReason = ignored
      ? (event.ignoredReason ?? 'ignored').replace(/[^a-z0-9_.]/g, '_').slice(0, 64)
      : null;
    const inserted = await this.prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO payment_webhook_events (
        id, provider, provider_event_id, provider_ref, kind, purpose, amount_minor, currency,
        payload_sha256, status, error_code, occurred_at, received_at, processed_at,
        next_attempt_at, subscription_ref, customer_ref, payment_key, related_refs, period_ends_at,
        refund_ref, refund_status, refund_key
      ) VALUES (
        ${randomUUID()}::uuid, ${provider}, ${event.eventId}, ${event.providerRef}, ${event.kind},
        ${event.purpose}, ${event.amount ? BigInt(event.amount.amountMinor) : null},
        ${event.amount?.currency ?? null},
        ${createHash('sha256').update(rawBody, 'utf8').digest('hex')},
        ${ignored ? 'ignored' : 'received'}, ${ignoredReason},
        ${occurredAt}, ${now}, ${ignored ? now : null}, ${ignored ? null : now},
        ${ctx.subscriptionRef}, ${ctx.customerRef}, ${ctx.paymentKey},
        ${ctx.relatedRefs}::text[], ${ctx.periodEndsAt},
        ${refund.refundRef}, ${refund.refundStatus}, ${refund.refundKey}
      )
      ON CONFLICT (provider, provider_event_id) DO NOTHING
      RETURNING id`;
    if (inserted.length === 0) {
      this.logger.log({ msg: 'payment webhook duplicate', provider, kind: event.kind });
      return 'duplicate';
    }
    if (ignored) {
      this.logger.log({ msg: 'payment webhook ignored', provider, code: ignoredReason });
      return 'ignored';
    }
    const outcome = await this.process(inserted[0]!.id, now);
    return outcome === 'skipped' ? 'duplicate' : outcome;
  }

  /**
   * Processes one stored event (first delivery or a reconciliation retry). Safe to call
   * concurrently and repeatedly: the row is locked and only `received` / `failed` rows run.
   */
  async process(eventId: string, now: Date = new Date()): Promise<WebhookProcessOutcome> {
    let attempts = 0;
    try {
      const outcome = await this.prisma.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<LockedEvent[]>`
          SELECT id, provider, provider_event_id, provider_ref, kind, purpose, amount_minor,
                 currency, status, attempts, subscription_ref, customer_ref, payment_key,
                 related_refs, period_ends_at, occurred_at, refund_ref, refund_status, refund_key
          FROM payment_webhook_events WHERE id = ${eventId}::uuid FOR UPDATE`;
        const row = rows[0];
        if (!row || (row.status !== 'received' && row.status !== 'failed')) return 'skipped';
        attempts = row.attempts + 1;
        return this.apply(tx, row, attempts, now);
      });
      return outcome;
    } catch (error) {
      if (attempts === 0) throw error;
      const code =
        error instanceof ProcessFailure
          ? error.code
          : error instanceof SubscriptionTransitionError
            ? `lifecycle_${error.reason}`.slice(0, 64)
            : 'processing_error';
      const terminal =
        (error instanceof ProcessFailure && error.terminal) ||
        attempts >= WEBHOOK_RETRY_POLICY.maxAttempts;
      await this.prisma.paymentWebhookEvent.updateMany({
        where: { id: eventId, status: { in: ['received', 'failed'] } },
        data: {
          status: terminal ? 'dead' : 'failed',
          errorCode: code,
          attempts,
          nextAttemptAt: terminal ? null : new Date(now.getTime() + webhookRetryDelayMs(attempts)),
        },
      });
      const level = terminal ? 'warn' : 'log';
      this.logger[level]({
        msg: terminal ? 'payment webhook dead-lettered' : 'payment webhook failed',
        eventId,
        code,
        attempts,
      });
      return terminal ? 'dead' : 'failed';
    }
  }

  private async apply(
    tx: DatabaseTransaction,
    row: LockedEvent,
    attempts: number,
    now: Date,
  ): Promise<WebhookProcessOutcome> {
    if (row.kind === 'refund.updated') return this.applyRefundEvent(tx, row, attempts, now);
    let payment = await this.resolvePayment(tx, row);
    if (!payment && SUBSCRIPTION_KINDS.has(row.kind)) {
      return this.applySubscriptionEvent(tx, row, attempts, now);
    }
    if (!payment && row.purpose !== 'initial' && PAYMENT_KINDS.has(row.kind)) {
      payment = await this.renewalPayment(tx, row, now);
    }
    if (!payment) {
      // A reference we never created: possibly our own row is not committed yet (race with the
      // checkout) — retry, then dead-letter (a mismatch the reconciliation report counts).
      throw new ProcessFailure('unknown_reference', false);
    }
    await this.recordAliases(tx, row, payment);
    if (
      row.amount_minor !== null &&
      (row.amount_minor !== payment.amount_minor || row.currency !== payment.currency)
    ) {
      // Never treat an amount mismatch as payment: dead-letter for a human.
      throw new ProcessFailure('amount_mismatch', true);
    }
    const kind = row.kind as PaymentWebhookKind;
    if (
      kind === 'payment.succeeded' &&
      payment.purpose === 'initial' &&
      row.subscription_ref !== null
    ) {
      // The mapping is written whichever event about the first payment is processed first —
      // also when the payment was already settled (by the return callback or another event).
      await this.upsertSubscription(tx, row, payment, now);
    }
    const current = payment.status as PaymentStatus;
    const target = STATUS_OF_KIND[kind];
    const purpose = (payment.purpose as PaymentPurpose) ?? (row.purpose as PaymentPurpose);
    let changed = false;
    if (target !== undefined) {
      if (!isForward(current, target)) {
        // Stale or repeated news (a late `pending`, a second success): nothing to change.
        await this.finish(tx, row.id, payment, 'ignored', attempts, now, 'stale_status');
        return 'ignored';
      }
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: target,
          ...(target === 'refunded' ? { refundedMinor: payment.amount_minor } : {}),
          ...(target === 'pending' ? {} : { settledAt: now, nextCheckAt: null }),
          failureCode:
            target === 'declined' ? 'declined' : target === 'canceled' ? 'canceled' : null,
        },
      });
      // P9-09 (ADR-0081): redeem or release the coupon reserved for this payment.
      await settleCouponForPaymentIn(tx, payment.id, target, now, this.logger);
      changed = true;
    }
    const input = lifecycleInputForPayment(
      { source: 'webhook', kind, purpose, provider: row.provider, ref: row.provider_ref },
      lifecyclePeriodEnd(kind, purpose, payment.period_ends_at ?? row.period_ends_at),
    );
    let noop: string | null = null;
    if (input !== null) {
      noop = await this.applyLifecycle(tx, {
        userId: payment.user_id,
        event: input.event as SubscriptionEvent,
        eventKey: input.eventKey,
        source: input.source,
        ...(input.periodEnd === undefined ? {} : { periodEnd: input.periodEnd }),
        ...(payment.plan_key ? { planKey: payment.plan_key } : {}),
        now,
      });
    }
    const status = changed || (input !== null && noop === null) ? 'processed' : 'ignored';
    await this.finish(tx, row.id, payment, status, attempts, now, noop);
    return status;
  }

  /**
   * `refund.updated` (P9-10, ADR-0101). The refund row: ours (by provider refund id, or by our
   * key echoed back in metadata — the webhook can beat the API's own record of the id), else a
   * new `provider`-origin row (a refund made at the provider). Its status moves forward only
   * (`isRefundTransition`; a database trigger enforces the same and the money ceiling). Then the
   * payment: refunded amount = what succeeded (never lowered by a late, partial view; lowered only
   * when this event turns a succeeded refund into a failed one — flagged `refund_reversed` for a
   * human, the payment status is not moved back); status forward to `partially_refunded` /
   * `refunded`; on `refunded`, the coupon settle and the lifecycle `refund` (event key of
   * `payment.refunded` on the same payment-intent reference as `charge.refunded`, so it applies
   * once). A refund of a payment that is not settled yet is retried.
   */
  private async applyRefundEvent(
    tx: DatabaseTransaction,
    row: LockedEvent,
    attempts: number,
    now: Date,
  ): Promise<WebhookProcessOutcome> {
    if (row.refund_ref === null || row.refund_status === null || row.amount_minor === null) {
      throw new ProcessFailure('invalid_refund_event', true);
    }
    const refunds = await tx.$queryRaw<LockedRefund[]>`
      SELECT id, payment_id, provider_refund_ref, amount_minor, status FROM payment_refunds
      WHERE provider = ${row.provider}
        AND (provider_refund_ref = ${row.refund_ref}
             OR (${row.refund_key}::text IS NOT NULL AND idempotency_key = ${row.refund_key}))
      ORDER BY (provider_refund_ref IS NOT DISTINCT FROM ${row.refund_ref}) DESC
      LIMIT 1 FOR UPDATE`;
    let refund = refunds[0];
    let payment: LockedPayment | undefined;
    if (refund) {
      const rows = await tx.$queryRaw<LockedPayment[]>`
        SELECT id, user_id, status, purpose, plan_key, amount_minor, currency, period_ends_at
        FROM payments WHERE id = ${refund.payment_id}::uuid FOR UPDATE`;
      payment = rows[0];
    } else {
      payment = await this.resolvePayment(tx, row);
    }
    if (!payment) throw new ProcessFailure('unknown_reference', false);
    await this.recordAliases(tx, row, payment);
    if (row.currency !== payment.currency || row.amount_minor > payment.amount_minor) {
      throw new ProcessFailure('amount_mismatch', true);
    }
    if (refund && refund.amount_minor !== row.amount_minor) {
      throw new ProcessFailure('amount_mismatch', true);
    }
    if (refund?.provider_refund_ref && refund.provider_refund_ref !== row.refund_ref) {
      // Our key came back on a different provider refund: never merge two refunds.
      throw new ProcessFailure('refund_mismatch', true);
    }
    const current = payment.status as PaymentStatus;
    if (current !== 'succeeded' && current !== 'partially_refunded' && current !== 'refunded') {
      throw new ProcessFailure('payment_not_settled', false);
    }
    const target = row.refund_status as RefundStatus;
    const final = target !== 'pending';
    let previous: RefundStatus | null = null;
    let refundChanged = false;
    try {
      if (!refund) {
        const id = randomUUID();
        await tx.$executeRaw`
          INSERT INTO payment_refunds (
            id, payment_id, user_id, provider, provider_refund_ref, amount_minor, currency, status,
            origin, idempotency_key, failure_code, settled_at, created_at, updated_at
          ) VALUES (
            ${id}::uuid, ${payment.id}::uuid, ${payment.user_id}::uuid, ${row.provider},
            ${row.refund_ref}, ${row.amount_minor}, ${payment.currency}, ${target}, 'provider',
            ${`webhook:${row.provider}:${row.refund_ref}`.slice(0, 128)},
            ${target === 'failed' || target === 'canceled' ? `refund_${target}` : null},
            ${final ? now : null}, ${now}, ${now}
          )`;
        refund = {
          id,
          payment_id: payment.id,
          provider_refund_ref: row.refund_ref,
          amount_minor: row.amount_minor,
          status: target,
        };
        refundChanged = true;
      } else {
        previous = refund.status as RefundStatus;
        const move = isRefundTransition(previous, target);
        if (move || refund.provider_refund_ref === null) {
          await tx.$executeRaw`
            UPDATE payment_refunds SET
              provider_refund_ref = COALESCE(provider_refund_ref, ${row.refund_ref}),
              status = ${move ? target : previous},
              failure_code = COALESCE(${
                move && (target === 'failed' || target === 'canceled') ? `refund_${target}` : null
              }::text, failure_code),
              settled_at = COALESCE(${move && final ? now : null}::timestamptz, settled_at),
              updated_at = ${now}
            WHERE id = ${refund.id}::uuid`;
          refundChanged = move;
        }
      }
    } catch (error) {
      if (error instanceof Error && /payment_refunds_within_payment/.test(error.message)) {
        // The provider reports more refunded than the payment: a human must look.
        throw new ProcessFailure('refund_exceeds_payment', true);
      }
      throw error;
    }
    if (!refundChanged) {
      await this.finish(tx, row.id, payment, 'ignored', attempts, now, 'stale_status');
      return 'ignored';
    }
    const amounts = await tx.$queryRaw<{ refunded: bigint | null; paid: bigint }[]>`
      SELECT (SELECT SUM(amount_minor)::bigint FROM payment_refunds
               WHERE payment_id = ${payment.id}::uuid AND status = 'succeeded') AS refunded,
             refunded_minor AS paid
      FROM payments WHERE id = ${payment.id}::uuid`;
    const succeeded = amounts[0]?.refunded ?? 0n;
    const before = amounts[0]?.paid ?? 0n;
    const reversal = previous === 'succeeded' && target === 'failed';
    let refundedMinor: bigint;
    let next: PaymentStatus = current;
    if (reversal) {
      refundedMinor = before > row.amount_minor ? before - row.amount_minor : 0n;
    } else {
      refundedMinor = succeeded > before ? succeeded : before;
      if (refundedMinor >= payment.amount_minor) {
        refundedMinor = payment.amount_minor;
        next = 'refunded';
      } else if (refundedMinor > 0n) {
        next = 'partially_refunded';
      }
    }
    const forward = isForward(current, next);
    await tx.payment.update({
      where: { id: payment.id },
      data: { refundedMinor, ...(forward ? { status: next } : {}) },
    });
    let noop: string | null = reversal ? 'refund_reversed' : null;
    if (forward && next === 'refunded') {
      await settleCouponForPaymentIn(tx, payment.id, next, now, this.logger);
      const input = lifecycleInputForPayment({
        source: 'webhook',
        kind: 'payment.refunded',
        purpose: payment.purpose as PaymentPurpose,
        provider: row.provider,
        ref: row.provider_ref,
      });
      if (input !== null) {
        noop =
          (await this.applyLifecycle(tx, {
            userId: payment.user_id,
            event: input.event as SubscriptionEvent,
            eventKey: input.eventKey,
            source: input.source,
            ...(payment.plan_key ? { planKey: payment.plan_key } : {}),
            now,
          })) ?? noop;
      }
    }
    await this.finish(tx, row.id, payment, 'processed', attempts, now, noop);
    return 'processed';
  }

  /**
   * Applies a provider-driven lifecycle event; returns `null` when applied, or a code when the
   * current state makes it meaningless (P9-06, state-aware): a renewal paid while `past_due` is
   * a `recover`; `payment_failed` outside `active`, and a cancel / resume / expire the state
   * does not allow, are no-ops. "No subscription yet" is rethrown (retried: the activation may
   * still arrive out of order).
   */
  private async applyLifecycle(
    tx: DatabaseTransaction,
    input: Parameters<SubscriptionLifecycleService['applyIn']>[1],
  ): Promise<string | null> {
    try {
      await this.lifecycle.applyIn(tx, input);
      return null;
    } catch (error) {
      if (!(error instanceof SubscriptionTransitionError)) throw error;
      if (
        error.reason === 'invalid_transition' &&
        input.event === 'renew' &&
        error.from === 'past_due'
      ) {
        await this.lifecycle.applyIn(tx, { ...input, event: 'recover' });
        return null;
      }
      const tolerated: readonly SubscriptionEvent[] = [
        'payment_failed',
        'cancel',
        'resume',
        'expire',
      ];
      if (
        tolerated.includes(input.event) &&
        (error.reason === 'invalid_transition' || error.reason === 'period_over')
      ) {
        return `lifecycle_${error.reason}`;
      }
      throw error;
    }
  }

  /**
   * The payment an event names (P9-06): by its reference or a related one (`payments` or
   * `payment_ref_aliases`), then — for an initial payment — by our idempotency key echoed back
   * in provider metadata. Locked `FOR UPDATE`.
   */
  private async resolvePayment(
    tx: DatabaseTransaction,
    row: LockedEvent,
  ): Promise<LockedPayment | undefined> {
    const refs = [row.provider_ref, ...(row.related_refs ?? [])];
    const direct = await tx.$queryRaw<LockedPayment[]>`
      SELECT id, user_id, status, purpose, plan_key, amount_minor, currency, period_ends_at
      FROM payments WHERE provider = ${row.provider} AND provider_ref = ANY(${refs}::text[])
      ORDER BY (provider_ref = ${row.provider_ref}) DESC, created_at ASC
      LIMIT 1 FOR UPDATE`;
    if (direct[0]) return direct[0];
    const aliased = await tx.$queryRaw<LockedPayment[]>`
      SELECT p.id, p.user_id, p.status, p.purpose, p.plan_key, p.amount_minor, p.currency,
             p.period_ends_at
      FROM payment_ref_aliases a JOIN payments p ON p.id = a.payment_id
      WHERE a.provider = ${row.provider} AND a.ref = ANY(${refs}::text[])
      ORDER BY a.created_at ASC LIMIT 1 FOR UPDATE OF p`;
    if (aliased[0]) return aliased[0];
    if (
      row.payment_key !== null &&
      row.purpose === 'initial' &&
      !SUBSCRIPTION_KINDS.has(row.kind)
    ) {
      const byKey = await tx.$queryRaw<LockedPayment[]>`
        SELECT id, user_id, status, purpose, plan_key, amount_minor, currency, period_ends_at
        FROM payments WHERE provider = ${row.provider} AND idempotency_key = ${row.payment_key}
        FOR UPDATE`;
      return byKey[0];
    }
    return undefined;
  }

  /** Remembers the event's other ids for this payment (first writer wins; never re-pointed). */
  private async recordAliases(
    tx: DatabaseTransaction,
    row: LockedEvent,
    payment: LockedPayment,
  ): Promise<void> {
    const refs = [row.provider_ref, ...(row.related_refs ?? [])];
    for (const ref of new Set(refs)) {
      await tx.$executeRaw`
        INSERT INTO payment_ref_aliases (id, payment_id, user_id, provider, ref, created_at)
        SELECT ${randomUUID()}::uuid, ${payment.id}::uuid, ${payment.user_id}::uuid,
               ${row.provider}, ${ref}, now()
        WHERE NOT EXISTS (
          SELECT 1 FROM payments WHERE provider = ${row.provider} AND provider_ref = ${ref}
        )
        ON CONFLICT (provider, ref) DO NOTHING`;
    }
  }

  private async lockSubscription(
    tx: DatabaseTransaction,
    provider: string,
    subscriptionRef: string,
  ): Promise<LockedSubscription | undefined> {
    const rows = await tx.$queryRaw<LockedSubscription[]>`
      SELECT id, user_id, status, plan_key, amount_minor, currency, last_event_at
      FROM payment_subscriptions WHERE provider = ${provider} AND subscription_ref = ${subscriptionRef}
      FOR UPDATE`;
    return rows[0];
  }

  /**
   * The subscription mapping for an initial payment (created, or completed with the customer
   * and period). A mapping that belongs to another user is never re-pointed: dead letter.
   */
  private async upsertSubscription(
    tx: DatabaseTransaction,
    row: LockedEvent,
    payment: LockedPayment,
    now: Date,
  ): Promise<LockedSubscription> {
    const subscriptionRef = row.subscription_ref as string;
    const rows = await tx.$queryRaw<LockedSubscription[]>`
      INSERT INTO payment_subscriptions (
        id, user_id, provider, subscription_ref, customer_ref, initial_payment_id, plan_key,
        amount_minor, currency, status, current_period_end, created_at, updated_at
      ) VALUES (
        ${randomUUID()}::uuid, ${payment.user_id}::uuid, ${row.provider}, ${subscriptionRef},
        ${row.customer_ref}, ${payment.id}::uuid, ${payment.plan_key}, ${payment.amount_minor},
        ${payment.currency}, 'active', ${row.period_ends_at ?? payment.period_ends_at}, ${now}, ${now}
      )
      ON CONFLICT (provider, subscription_ref) DO UPDATE SET
        customer_ref = COALESCE(payment_subscriptions.customer_ref, EXCLUDED.customer_ref),
        initial_payment_id = COALESCE(payment_subscriptions.initial_payment_id, EXCLUDED.initial_payment_id),
        current_period_end = COALESCE(payment_subscriptions.current_period_end, EXCLUDED.current_period_end),
        updated_at = EXCLUDED.updated_at
      WHERE payment_subscriptions.user_id = EXCLUDED.user_id
      RETURNING id, user_id, status, plan_key, amount_minor, currency, last_event_at`;
    if (!rows[0]) throw new ProcessFailure('subscription_owner_mismatch', true);
    return rows[0];
  }

  /**
   * A renewal (or a failed renewal) that names only the provider subscription: a new
   * `payments` row (purpose from the event) for the mapping's user — only when the amount and
   * currency are exactly the recurring ones we sell (else dead letter, never paid).
   */
  private async renewalPayment(
    tx: DatabaseTransaction,
    row: LockedEvent,
    now: Date,
  ): Promise<LockedPayment | undefined> {
    if (row.subscription_ref === null || row.amount_minor === null) return undefined;
    const subscription = await this.lockSubscription(tx, row.provider, row.subscription_ref);
    if (!subscription) return undefined;
    if (row.amount_minor !== subscription.amount_minor || row.currency !== subscription.currency) {
      throw new ProcessFailure('amount_mismatch', true);
    }
    const id = randomUUID();
    await tx.$executeRaw`
      INSERT INTO payments (
        id, user_id, provider, provider_ref, purpose, plan_key, amount_minor, currency, status,
        idempotency_key, period_ends_at, created_at, updated_at, billing_interval
      ) VALUES (
        ${id}::uuid, ${subscription.user_id}::uuid, ${row.provider}, ${row.provider_ref},
        ${row.purpose}, ${subscription.plan_key}, ${subscription.amount_minor},
        ${subscription.currency}, 'pending', ${`webhook:${row.id}`}, ${row.period_ends_at},
        ${now}, ${now},
        -- The renewal bills the interval the subscription was bought for (P10-06, MRR / ARR).
        (SELECT p.billing_interval FROM payment_subscriptions s
           JOIN payments p ON p.id = s.initial_payment_id
          WHERE s.provider = ${row.provider} AND s.subscription_ref = ${row.subscription_ref})
      )`;
    const rows = await tx.$queryRaw<LockedPayment[]>`
      SELECT id, user_id, status, purpose, plan_key, amount_minor, currency, period_ends_at
      FROM payments WHERE id = ${id}::uuid FOR UPDATE`;
    return rows[0];
  }

  /**
   * `subscription.canceled` / `.resumed` / `.ended` for a provider subscription (P9-06): the
   * mapping's user gets `cancel` / `resume` / `expire` (event key from the provider event id, so
   * a later cancel after a resume is a new event), unless a newer event was already applied.
   */
  private async applySubscriptionEvent(
    tx: DatabaseTransaction,
    row: LockedEvent,
    attempts: number,
    now: Date,
  ): Promise<WebhookProcessOutcome> {
    if (row.subscription_ref === null) throw new ProcessFailure('unknown_reference', false);
    let subscription = await this.lockSubscription(tx, row.provider, row.subscription_ref);
    if (!subscription && row.payment_key !== null) {
      // Out of order: the subscription event came before the checkout's. Our key in the
      // subscription metadata still names the initial payment.
      const initial = await tx.$queryRaw<LockedPayment[]>`
        SELECT id, user_id, status, purpose, plan_key, amount_minor, currency, period_ends_at
        FROM payments WHERE provider = ${row.provider} AND idempotency_key = ${row.payment_key}
        FOR UPDATE`;
      if (initial[0]) subscription = await this.upsertSubscription(tx, row, initial[0], now);
    }
    if (!subscription) throw new ProcessFailure('unknown_reference', false);
    const done = async (status: 'processed' | 'ignored', code: string | null) => {
      await tx.paymentWebhookEvent.update({
        where: { id: row.id },
        data: {
          status,
          attempts,
          errorCode: code,
          userId: subscription.user_id,
          processedAt: now,
          nextAttemptAt: null,
        },
      });
      return status;
    };
    if (
      subscription.last_event_at !== null &&
      row.occurred_at.getTime() < subscription.last_event_at.getTime()
    ) {
      return done('ignored', 'stale_event');
    }
    if (subscription.status === 'ended' && row.kind !== 'subscription.ended') {
      return done('ignored', 'subscription_ended');
    }
    const status =
      row.kind === 'subscription.ended'
        ? 'ended'
        : row.kind === 'subscription.canceled'
          ? 'cancel_scheduled'
          : 'active';
    await tx.$executeRaw`
      UPDATE payment_subscriptions SET
        status = ${status},
        current_period_end = COALESCE(${row.period_ends_at}, current_period_end),
        last_event_at = ${row.occurred_at},
        updated_at = ${now}
      WHERE id = ${subscription.id}::uuid`;
    const input = lifecycleInputForPayment({
      source: 'webhook',
      kind: row.kind as PaymentWebhookKind,
      purpose: row.purpose as PaymentPurpose,
      provider: row.provider,
      ref: row.provider_event_id,
    });
    if (input === null) return done('ignored', null);
    const noop = await this.applyLifecycle(tx, {
      userId: subscription.user_id,
      event: input.event as SubscriptionEvent,
      eventKey: input.eventKey,
      source: input.source,
      now,
    });
    return done(noop === null ? 'processed' : 'ignored', noop);
  }

  private async finish(
    tx: DatabaseTransaction,
    eventId: string,
    payment: LockedPayment,
    status: 'processed' | 'ignored',
    attempts: number,
    now: Date,
    errorCode: string | null,
  ): Promise<void> {
    await tx.paymentWebhookEvent.update({
      where: { id: eventId },
      data: {
        status,
        attempts,
        errorCode,
        userId: payment.user_id,
        paymentId: payment.id,
        processedAt: now,
        nextAttemptAt: null,
      },
    });
  }
}

/**
 * The period end the lifecycle needs: `activate` / `renew` / `recover` take the payment's
 * paid-through date (`renew` / `recover` require one); every other event takes none.
 */
function lifecyclePeriodEnd(
  kind: PaymentWebhookKind,
  purpose: PaymentPurpose,
  periodEndsAt: Date | null,
): Date | null | undefined {
  if (kind === 'payment.succeeded' || kind === 'subscription.renewed') {
    return purpose === 'initial' ? periodEndsAt : (periodEndsAt ?? undefined);
  }
  return undefined;
}
