import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  isPaymentError,
  money,
  REFUND_REASONS,
  type PaymentCurrency,
  type PaymentRegistry,
  type RefundReason,
} from '@habit/payments';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { PAYMENT_REGISTRY } from './payments.providers.js';

/**
 * Refunds through the provider layer (backlog P9-10 part 1, ADR-0101). Called by the admin
 * refund action (P9-10 part 2, ADR-0102: permission, step-up, reason, request key, audit through
 * {@link RefundHooks} in the hold transaction).
 *
 * 1. **Hold** (one transaction, payment row locked `FOR UPDATE`): the request key is looked up
 *    first (a replay answers the first refund and changes nothing); the payment must be settled
 *    (`succeeded` / `partially_refunded`), its provider must declare refunds (`refund_full`, and
 *    `refund_partial` for less than the whole payment), and the amount — integer minor units,
 *    default everything still refundable — must be at most the payment minus every refund that
 *    holds money (`requested`, `pending`, `succeeded`). A `requested` row is written: the amount
 *    is held before the provider is called, and a database trigger enforces the same ceiling.
 * 2. **Provider call** outside the transaction, with the row's idempotency key as the provider's
 *    (Stripe `Idempotency-Key` + `metadata.habit_refund_key`), so a retry can never refund twice.
 * 3. **Record** the provider's refund id and move `requested` → `pending`. The answer is never
 *    the final state: `succeeded` / `failed` / `canceled` arrive only by signed webhook
 *    (`refund.updated`, processed in `PaymentWebhookService`), which also moves the payment's
 *    refunded amount and status. A synchronous provider refusal (over-refund, invalid request,
 *    unknown payment) marks the row `failed` and releases the hold. A provider outage or an
 *    unreadable answer leaves it `requested` (still held): retrying with the same request key
 *    re-sends the same provider idempotency key — within {@link REFUND_RESEND_WINDOW_MS} only;
 *    later the stuck-refund sweep (ADR-0103, `billing.refunds-reconcile`) resolves it by lookup.
 *
 * Entitlements: a refund changes no plan by itself. When the webhooks show the whole payment
 * refunded, the existing `refund` lifecycle event applies (ADR-0076: `refunded`, plan withdrawn)
 * — exactly as a full `charge.refunded` already did (P9-06). Partial refunds change no state
 * (owner question, decision #91). The coupon place stays redeemed (decision #71 (6), interim).
 */
export const REFUND_REFUSAL_REASONS = [
  'payment_not_found',
  'not_refundable',
  'provider_not_supported',
  'partial_not_supported',
  'invalid_amount',
  'exceeds_refundable',
  'request_key_reused',
  'invalid_request',
  'provider_refused',
] as const;
export type RefundRefusalReason = (typeof REFUND_REFUSAL_REASONS)[number];

/** A refund we refuse; nothing moved. `providerCode` names a provider refusal (lower-case). */
export class RefundRefused extends Error {
  override readonly name = 'RefundRefused';
  constructor(
    readonly reason: RefundRefusalReason,
    readonly providerCode?: string,
  ) {
    super(`Refund refused: ${reason}`);
  }
}

/**
 * The provider could not be reached or answered unreadably. The refund stays `requested` (its
 * amount held); retry with the same request key.
 */
export class RefundProviderUnavailable extends Error {
  override readonly name = 'RefundProviderUnavailable';
  constructor(readonly refundId: string) {
    super('Refund provider unavailable');
  }
}

/**
 * P9-10 part 2 (ADR-0103): a `requested` refund is re-sent with its key only within this window
 * of its creation. Stripe forgets idempotency keys after 24 h, so a later re-send could refund
 * twice; past the window a retry answers the stored refund unchanged and the stuck-refund sweep
 * (`billing.refunds-reconcile`) resolves it by lookup. One hour short of 24 h leaves room for a
 * slow call.
 */
export const REFUND_RESEND_WINDOW_MS = 23 * 3_600_000;

export const REFUND_STATUSES = ['requested', 'pending', 'succeeded', 'failed', 'canceled'] as const;
export type RefundStatus = (typeof REFUND_STATUSES)[number];

/** Statuses whose amount counts against the payment (held or paid out). */
export const REFUND_HOLDING_STATUSES: readonly RefundStatus[] = [
  'requested',
  'pending',
  'succeeded',
];

/** Forward-only refund statuses (mirrors the `payment_refunds_guard` trigger). */
export function isRefundTransition(from: RefundStatus, to: RefundStatus): boolean {
  if (from === to) return false;
  if (from === 'requested') return to !== 'requested';
  if (from === 'pending') return to === 'succeeded' || to === 'failed' || to === 'canceled';
  // A refund that succeeded can still fail at the bank (Stripe); failed / canceled are final.
  return from === 'succeeded' && to === 'failed';
}

export interface RefundRequest {
  readonly paymentId: string;
  /** Integer minor units in the payment's currency; omitted = everything still refundable. */
  readonly amountMinor?: number;
  readonly reason: RefundReason;
  /** The caller's UUID for this attempt; a retry sends the same one. */
  readonly requestKey: string;
  /** `admin:<id>` or `system:<name>` — an actor string, never a foreign key. */
  readonly requestedBy: string;
}

export interface RefundView {
  readonly id: string;
  readonly paymentId: string;
  readonly userId: string;
  readonly provider: string;
  readonly providerRefundRef: string | null;
  readonly amountMinor: number;
  readonly currency: string;
  readonly status: RefundStatus;
  readonly reason: string | null;
  readonly origin: 'api' | 'provider';
  readonly requestedBy: string | null;
  readonly failureCode: string | null;
  readonly createdAt: string;
  readonly settledAt: string | null;
}

/**
 * Optional callbacks a caller runs **inside** the hold transaction (P9-10 part 2: the admin
 * action writes its audit record there, so the reservation and its audit commit together).
 * A hook that throws rolls the reservation back.
 */
export interface RefundHooks {
  /** After the `requested` row is written (not on a replay). */
  readonly onHeld?: (
    tx: DatabaseTransaction,
    refund: RefundView,
    context: { readonly refundableBeforeMinor: number },
  ) => Promise<void>;
  /**
   * When the hold refuses (payment unknown or not settled, provider without refunds, over-refund,
   * key reused, …). Nothing else was written; the transaction commits what the hook writes and the
   * refusal is thrown after it.
   */
  readonly onRefused?: (
    tx: DatabaseTransaction,
    refusal: RefundRefused,
    payment: { readonly id: string; readonly provider: string } | null,
  ) => Promise<void>;
}

export interface RefundResultView {
  readonly refund: RefundView;
  /** True when the request key had already been used for this refund (nothing new happened). */
  readonly replayed: boolean;
}

interface RefundRow {
  id: string;
  payment_id: string;
  user_id: string;
  provider: string;
  provider_refund_ref: string | null;
  amount_minor: bigint;
  currency: string;
  status: string;
  reason: string | null;
  origin: string;
  requested_by: string | null;
  failure_code: string | null;
  created_at: Date;
  settled_at: Date | null;
}

interface LockedPayment {
  id: string;
  user_id: string;
  provider: string;
  provider_ref: string;
  status: string;
  amount_minor: bigint;
  refunded_minor: bigint;
  currency: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTOR = /^(admin|system):[A-Za-z0-9._-]{1,80}$/;
const REFUND_COLUMNS = `id, payment_id, user_id, provider, provider_refund_ref, amount_minor,
  currency, status, reason, origin, requested_by, failure_code, created_at, settled_at`;

/** The idempotency key a request key becomes (stored and sent to the provider). */
export function refundIdempotencyKey(requestKey: string): string {
  return `refund:${requestKey.toLowerCase()}`;
}

export function toRefundView(row: RefundRow): RefundView {
  return {
    id: row.id,
    paymentId: row.payment_id,
    userId: row.user_id,
    provider: row.provider,
    providerRefundRef: row.provider_refund_ref,
    amountMinor: Number(row.amount_minor),
    currency: row.currency,
    status: row.status as RefundStatus,
    reason: row.reason,
    origin: row.origin as 'api' | 'provider',
    requestedBy: row.requested_by,
    failureCode: row.failure_code,
    createdAt: row.created_at.toISOString(),
    settledAt: row.settled_at?.toISOString() ?? null,
  };
}

/** Provider refusals that prove no refund was made (the hold is released). */
const DEFINITIVE_PROVIDER_ERRORS: ReadonlySet<string> = new Set([
  'REFUND_EXCEEDS_CAPTURED',
  'PAYMENT_INVALID_REQUEST',
  'PAYMENT_NOT_FOUND',
  'CAPABILITY_NOT_SUPPORTED',
  'IDEMPOTENCY_KEY_REUSED',
]);

type Held =
  | { readonly kind: 'done'; readonly row: RefundRow }
  | { readonly kind: 'refused'; readonly error: RefundRefused }
  | {
      readonly kind: 'submit';
      readonly row: RefundRow;
      readonly payment: LockedPayment;
      readonly partial: boolean;
      readonly replayed: boolean;
    };

@Injectable()
export class PaymentRefundService {
  private readonly logger = new Logger('PaymentRefunds');

  constructor(
    private readonly prisma: PrismaService,
    @Inject(PAYMENT_REGISTRY) private readonly registry: PaymentRegistry,
  ) {}

  async requestRefund(
    input: RefundRequest,
    now: Date = new Date(),
    hooks: RefundHooks = {},
  ): Promise<RefundResultView> {
    if (
      !UUID.test(input.requestKey) ||
      !UUID.test(input.paymentId) ||
      !ACTOR.test(input.requestedBy) ||
      !(REFUND_REASONS as readonly string[]).includes(input.reason)
    ) {
      throw new RefundRefused('invalid_request');
    }
    if (
      input.amountMinor !== undefined &&
      (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0)
    ) {
      throw new RefundRefused('invalid_amount');
    }
    const key = refundIdempotencyKey(input.requestKey);
    const held = await this.hold(input, key, now, hooks);
    if (held.kind === 'refused') throw held.error;
    if (held.kind === 'done') return { refund: toRefundView(held.row), replayed: true };
    return { refund: await this.submit(held, key, input.reason, now), replayed: held.replayed };
  }

  /** Step 1: replay check, refusals and the `requested` row, under the payment's row lock. */
  private hold(input: RefundRequest, key: string, now: Date, hooks: RefundHooks): Promise<Held> {
    return this.prisma.$transaction(async (tx) => {
      let locked: { id: string; provider: string } | null = null;
      try {
        return await this.holdIn(tx, input, key, now, hooks, (p) => (locked = p));
      } catch (error) {
        // A refusal is decided in JavaScript (no failed statement), so the transaction is still
        // usable: the caller's refusal record commits with nothing else.
        if (!(error instanceof RefundRefused) || !hooks.onRefused) throw error;
        await hooks.onRefused(tx, error, locked);
        return { kind: 'refused', error } satisfies Held;
      }
    });
  }

  private async holdIn(
    tx: DatabaseTransaction,
    input: RefundRequest,
    key: string,
    now: Date,
    hooks: RefundHooks,
    lockedPayment: (payment: { id: string; provider: string }) => void,
  ): Promise<Held> {
    const payments = await tx.$queryRaw<LockedPayment[]>`
      SELECT id, user_id, provider, provider_ref, status, amount_minor, refunded_minor, currency
      FROM payments WHERE id = ${input.paymentId}::uuid FOR UPDATE`;
    const payment = payments[0];
    if (payment) lockedPayment({ id: payment.id, provider: payment.provider });
    const existing = await tx.$queryRawUnsafe<RefundRow[]>(
      `SELECT ${REFUND_COLUMNS} FROM payment_refunds WHERE idempotency_key = $1`,
      key,
    );
    const first = existing[0];
    if (first) {
      if (
        first.payment_id !== input.paymentId ||
        (input.amountMinor !== undefined && BigInt(input.amountMinor) !== first.amount_minor)
      ) {
        throw new RefundRefused('request_key_reused');
      }
      if (
        first.status !== 'requested' ||
        !payment ||
        now.getTime() - first.created_at.getTime() >= REFUND_RESEND_WINDOW_MS
      ) {
        return { kind: 'done', row: first };
      }
      // Accepted by us but never by the provider (an outage): send the same key again.
      return {
        kind: 'submit',
        row: first,
        payment,
        partial: first.amount_minor !== payment.amount_minor,
        replayed: true,
      };
    }
    if (!payment) throw new RefundRefused('payment_not_found');
    if (payment.status !== 'succeeded' && payment.status !== 'partially_refunded') {
      throw new RefundRefused('not_refundable');
    }
    const gateway = this.registry.byProvider(payment.provider);
    if (!gateway?.enabled || !gateway.supports('refund_full')) {
      // Zarinpal has no refund API; a manual "refunded outside the gateway" record is an owner
      // decision (#85 (1)), not built.
      throw new RefundRefused('provider_not_supported');
    }
    const sums = await tx.$queryRaw<{ held: bigint | null }[]>`
      SELECT SUM(amount_minor)::bigint AS held FROM payment_refunds
      WHERE payment_id = ${payment.id}::uuid
        AND status IN ('requested', 'pending', 'succeeded')`;
    const heldMinor = sums[0]?.held ?? 0n;
    const already = heldMinor > payment.refunded_minor ? heldMinor : payment.refunded_minor;
    const remaining = payment.amount_minor - already;
    if (remaining <= 0n) throw new RefundRefused('exceeds_refundable');
    const amount = input.amountMinor === undefined ? remaining : BigInt(input.amountMinor);
    if (amount > remaining) throw new RefundRefused('exceeds_refundable');
    const partial = amount !== payment.amount_minor;
    if (partial && !gateway.supports('refund_partial')) {
      throw new RefundRefused('partial_not_supported');
    }
    const rows = await tx.$queryRawUnsafe<RefundRow[]>(
      `INSERT INTO payment_refunds (
         id, payment_id, user_id, provider, amount_minor, currency, status, reason, origin,
         requested_by, idempotency_key, created_at, updated_at
       ) VALUES (
         gen_random_uuid(), $1::uuid, $2::uuid, $3, $4, $5, 'requested', $6, 'api', $7, $8, $9, $9
       ) RETURNING ${REFUND_COLUMNS}`,
      payment.id,
      payment.user_id,
      payment.provider,
      amount,
      payment.currency,
      input.reason,
      input.requestedBy,
      key,
      now,
    );
    const row = rows[0]!;
    await hooks.onHeld?.(tx, toRefundView(row), { refundableBeforeMinor: Number(remaining) });
    return { kind: 'submit', row, payment, partial, replayed: false };
  }

  /** Steps 2–3: the provider call (outside any transaction) and what it tells us. */
  private async submit(
    held: Extract<Held, { kind: 'submit' }>,
    key: string,
    reason: RefundReason,
    now: Date,
  ): Promise<RefundView> {
    const { row, payment } = held;
    const gateway = this.registry.byProvider(payment.provider);
    if (!gateway?.enabled) throw new RefundProviderUnavailable(row.id);
    const amount = money(Number(row.amount_minor), row.currency as PaymentCurrency);
    let refundRef: string;
    let failed: boolean;
    try {
      const result = await gateway.refund({
        idempotencyKey: key,
        providerRef: payment.provider_ref,
        ...(held.partial ? { amount } : {}),
        reason,
      });
      refundRef = result.refundRef;
      failed = result.status === 'failed';
    } catch (error) {
      if (isPaymentError(error) && DEFINITIVE_PROVIDER_ERRORS.has(error.code)) {
        const code = error.code.toLowerCase();
        await this.prisma.$executeRaw`
          UPDATE payment_refunds SET status = 'failed', failure_code = ${code},
            settled_at = ${now}, updated_at = ${now}
          WHERE id = ${row.id}::uuid AND status = 'requested'`;
        this.logger.warn({ msg: 'refund refused by provider', refundId: row.id, code });
        throw new RefundRefused('provider_refused', code);
      }
      this.logger.warn({
        msg: 'refund provider unavailable',
        refundId: row.id,
        code: isPaymentError(error) ? error.code : 'unexpected',
      });
      throw new RefundProviderUnavailable(row.id);
    }
    const updated = await this.prisma.$queryRawUnsafe<RefundRow[]>(
      `UPDATE payment_refunds SET
         provider_refund_ref = COALESCE(provider_refund_ref, $2),
         status = CASE WHEN status = 'requested' THEN $3 ELSE status END,
         failure_code = CASE WHEN status = 'requested' AND $3 = 'failed'
                             THEN 'provider_failed' ELSE failure_code END,
         settled_at = CASE WHEN status = 'requested' AND $3 = 'failed' THEN $4 ELSE settled_at END,
         updated_at = $4
       WHERE id = $1::uuid
       RETURNING ${REFUND_COLUMNS}`,
      row.id,
      refundRef,
      failed ? 'failed' : 'pending',
      now,
    );
    this.logger.log({ msg: 'refund submitted', refundId: row.id, provider: payment.provider });
    return toRefundView(updated[0]!);
  }

  /** The most recent refunds of every payment, newest first (admin view). */
  async listRecent(limit: number): Promise<RefundView[]> {
    const rows = await this.prisma.$queryRawUnsafe<RefundRow[]>(
      `SELECT ${REFUND_COLUMNS} FROM payment_refunds ORDER BY created_at DESC, id DESC LIMIT $1`,
      Math.max(1, Math.min(100, Math.trunc(limit))),
    );
    return rows.map(toRefundView);
  }

  /** The refunds of one payment, oldest first (admin view and tests). */
  async listForPayment(paymentId: string): Promise<RefundView[]> {
    if (!UUID.test(paymentId)) return [];
    const rows = await this.prisma.$queryRawUnsafe<RefundRow[]>(
      `SELECT ${REFUND_COLUMNS} FROM payment_refunds WHERE payment_id = $1::uuid
       ORDER BY created_at ASC, id ASC`,
      paymentId,
    );
    return rows.map(toRefundView);
  }
}
