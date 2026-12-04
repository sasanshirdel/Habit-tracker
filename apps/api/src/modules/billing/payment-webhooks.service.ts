import { createHash, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  isPaymentError,
  type PaymentGateway,
  type PaymentRegistry,
  type PaymentStatus,
  type PaymentWebhookEvent,
  type PaymentWebhookKind,
  type PaymentPurpose,
} from '@habit/payments';
import type { SubscriptionEvent } from '@habit/shared-types';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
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
  return Math.min(
    WEBHOOK_RETRY_POLICY.baseDelayMs * 4 ** (n - 1),
    WEBHOOK_RETRY_POLICY.maxDelayMs,
  );
}

export type WebhookRejectReason = 'not_found' | 'unauthorized' | 'invalid_payload';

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

interface LockedEvent {
  id: string;
  provider: string;
  provider_ref: string;
  kind: string;
  purpose: string;
  amount_minor: bigint | null;
  currency: string | null;
  status: string;
  attempts: number;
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

    const inserted = await this.prisma.$queryRaw<{ id: string }[]>`
      INSERT INTO payment_webhook_events (
        id, provider, provider_event_id, provider_ref, kind, purpose, amount_minor, currency,
        payload_sha256, status, occurred_at, received_at, next_attempt_at
      ) VALUES (
        ${randomUUID()}::uuid, ${provider}, ${event.eventId}, ${event.providerRef}, ${event.kind},
        ${event.purpose}, ${event.amount ? BigInt(event.amount.amountMinor) : null},
        ${event.amount?.currency ?? null},
        ${createHash('sha256').update(rawBody, 'utf8').digest('hex')}, 'received',
        ${occurredAt}, ${now}, ${now}
      )
      ON CONFLICT (provider, provider_event_id) DO NOTHING
      RETURNING id`;
    if (inserted.length === 0) {
      this.logger.log({ msg: 'payment webhook duplicate', provider, kind: event.kind });
      return 'duplicate';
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
          SELECT id, provider, provider_ref, kind, purpose, amount_minor, currency, status, attempts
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
    const payments = await tx.$queryRaw<LockedPayment[]>`
      SELECT id, user_id, status, purpose, plan_key, amount_minor, currency, period_ends_at
      FROM payments WHERE provider = ${row.provider} AND provider_ref = ${row.provider_ref}
      FOR UPDATE`;
    const payment = payments[0];
    if (!payment) {
      // A reference we never created: possibly our own row is not committed yet (race with the
      // checkout) — retry, then dead-letter (a mismatch the reconciliation report counts).
      throw new ProcessFailure('unknown_reference', false);
    }
    if (
      row.amount_minor !== null &&
      (row.amount_minor !== payment.amount_minor || row.currency !== payment.currency)
    ) {
      // Never treat an amount mismatch as payment: dead-letter for a human.
      throw new ProcessFailure('amount_mismatch', true);
    }
    const kind = row.kind as PaymentWebhookKind;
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
          failureCode: target === 'declined' ? 'declined' : target === 'canceled' ? 'canceled' : null,
        },
      });
      changed = true;
    }
    const input = lifecycleInputForPayment(
      { source: 'webhook', kind, purpose, provider: row.provider, ref: row.provider_ref },
      lifecyclePeriodEnd(kind, purpose, payment.period_ends_at),
    );
    if (input !== null) {
      await this.lifecycle.applyIn(tx, {
        userId: payment.user_id,
        event: input.event as SubscriptionEvent,
        eventKey: input.eventKey,
        source: input.source,
        ...(input.periodEnd === undefined ? {} : { periodEnd: input.periodEnd }),
        ...(payment.plan_key ? { planKey: payment.plan_key } : {}),
        now,
      });
    }
    const status = changed || input !== null ? 'processed' : 'ignored';
    await this.finish(tx, row.id, payment, status, attempts, now, null);
    return status;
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
