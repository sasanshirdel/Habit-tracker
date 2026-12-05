import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import type {
  CouponQuote,
  CouponRedemptionStatus,
  PlanCurrency,
  PlanPriceInterval,
} from '@habit/shared-types';
import { normalizeCouponCode } from '@habit/shared-validation';
import { ApiException } from '../../common/index.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import { Prisma } from '../../generated/prisma/client.js';
import {
  couponApplies,
  priceWithCoupon,
  withinValidity,
  type CouponPrice,
  type CouponTerms,
} from './coupon-pricing.js';

/**
 * Coupons (backlog P9-09, ADR-0081): the server-side pricing function the checkout (P9-08, #84)
 * calls, and the reservation / redemption that keeps every limit under concurrency.
 *
 * - {@link CouponService.quote} — the discounted price of an offered plan price, nothing
 *   reserved (`POST /billing/coupons/validate`).
 * - {@link reserveCouponIn} — inside the checkout's transaction, keyed by the **payment's
 *   idempotency key**: locks the coupon row (`FOR UPDATE`), re-checks every rule, takes the
 *   user's lowest free slot and inserts a `reserved` redemption. The insert trigger takes a
 *   place on `coupons.claimed_count`, whose CHECK refuses one more than `max_redemptions`; the
 *   partial unique `(coupon, user, user_slot)` index refuses one more than the per-user limit.
 *   So even a caller that skipped the lock could not over-redeem. Replaying the same key returns
 *   the same reservation.
 * - {@link attachCouponPaymentIn} — links the `payments` row once the checkout wrote it.
 * - {@link settleCouponForPaymentIn} — called wherever a payment settles (webhook processing,
 *   reconciliation, return callback): success → `redeemed`; declined / canceled → `released`
 *   (place given back).
 * - {@link releaseExpiredCouponReservations} — the hourly reconciliation releases reservations
 *   that never got a payment within {@link COUPON_POLICY.reservationTtlMs}, and any left
 *   reserved behind a failed payment.
 *
 * Every refusal is the same 422 `COUPON_INVALID` (unknown, malformed, inactive, expired, used
 * up, per-user limit, first-time only, wrong plan / interval / currency, price not offered), so
 * the API never reveals whether a code exists.
 */
export const COUPON_POLICY = {
  /** An unlinked reservation (no payment row yet) is released after this long. */
  reservationTtlMs: 30 * 60_000,
} as const;

export interface CouponTarget {
  planKey: string;
  interval: PlanPriceInterval;
  currency: PlanCurrency;
}

export interface CouponReserveInput extends CouponTarget {
  userId: string;
  code: string;
  /** The idempotency key the payment will carry (`payments.idempotency_key`). */
  idempotencyKey: string;
  now?: Date;
}

export interface CouponReservation {
  redemptionId: string;
  couponId: string;
  code: string;
  status: CouponRedemptionStatus;
  priceMinor: bigint;
  discountMinor: bigint;
  /** The amount to charge (send exactly this to the provider). */
  amountMinor: bigint;
  currency: PlanCurrency;
  expiresAt: Date;
}

/** 422 `COUPON_INVALID` — the one answer for every coupon that cannot be used. */
export function couponInvalidError(): ApiException {
  return new ApiException(
    HttpStatus.UNPROCESSABLE_ENTITY,
    'COUPON_INVALID',
    'This coupon cannot be used.',
  );
}

/** 409 `IDEMPOTENCY_KEY_REUSED` — the key already reserved a different coupon / user / price. */
export function couponKeyReusedError(): ApiException {
  return new ApiException(
    HttpStatus.CONFLICT,
    'IDEMPOTENCY_KEY_REUSED',
    'This idempotency key was used for a different coupon reservation.',
  );
}

class CouponRefused extends Error {
  constructor(readonly reason: string) {
    super(`coupon refused: ${reason}`);
  }
}

/**
 * Maps a database refusal raised by the coupon constraints and triggers (CHECK on
 * `claimed_count`, the per-user slot index, the guard trigger) to `COUPON_INVALID`, and a
 * duplicate idempotency key to `IDEMPOTENCY_KEY_REUSED`. Anything else is returned unchanged.
 */
export function mapCouponDatabaseError(error: unknown): unknown {
  if (error instanceof CouponRefused) return couponInvalidError();
  if (error instanceof ApiException) return error;
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const text = `${error.message} ${JSON.stringify(error.meta ?? {})}`;
    if (text.includes('coupon_redemptions_idempotency_key_key')) return couponKeyReusedError();
    if (
      error.code === 'P2002' ||
      error.code === 'P2004' ||
      /coupon|23514|23505|check constraint|check_violation/i.test(text)
    ) {
      return couponInvalidError();
    }
  }
  return error;
}

interface CouponRow {
  id: string;
  code: string;
  kind: string;
  percent_off: number | null;
  amount_off_irr: bigint | null;
  amount_off_usd: bigint | null;
  plan_keys: string[];
  intervals: string[];
  valid_from: Date | null;
  valid_until: Date | null;
  max_redemptions: number | null;
  per_user_limit: number;
  first_time_only: boolean;
  active: boolean;
  claimed_count: number;
}

const termsOf = (row: CouponRow): CouponTerms => ({
  kind: row.kind === 'fixed' ? 'fixed' : 'percent',
  percentOff: row.percent_off,
  amountOffIrr: row.amount_off_irr,
  amountOffUsd: row.amount_off_usd,
  planKeys: row.plan_keys,
  intervals: row.intervals,
  validFrom: row.valid_from,
  validUntil: row.valid_until,
  active: row.active,
});

async function couponByCodeIn(
  db: DatabaseTransaction,
  code: string,
  lock: boolean,
): Promise<CouponRow | undefined> {
  const rows = lock
    ? await db.$queryRaw<CouponRow[]>`
        SELECT id, code, kind, percent_off, amount_off_irr, amount_off_usd, plan_keys, intervals,
               valid_from, valid_until, max_redemptions, per_user_limit, first_time_only, active,
               claimed_count
        FROM coupons WHERE code = ${code} FOR UPDATE`
    : await db.$queryRaw<CouponRow[]>`
        SELECT id, code, kind, percent_off, amount_off_irr, amount_off_usd, plan_keys, intervals,
               valid_from, valid_until, max_redemptions, per_user_limit, first_time_only, active,
               claimed_count
        FROM coupons WHERE code = ${code}`;
  return rows[0];
}

/**
 * The offered price (active, not a placeholder) of the published version of an active plan, in
 * integer minor units, or null when that plan / interval / currency is not on sale.
 */
export async function offeredPriceIn(
  db: DatabaseTransaction,
  target: CouponTarget,
): Promise<bigint | null> {
  const price = await db.planPrice.findFirst({
    where: {
      currency: target.currency,
      interval: target.interval,
      active: true,
      placeholder: false,
      planVersion: { status: 'published', plan: { key: target.planKey, active: true } },
    },
    select: { amountMinor: true },
  });
  return price ? BigInt(price.amountMinor) : null;
}

/** Whether the user has ever paid (a settled successful payment, refunded or not). */
async function hasPaidIn(db: DatabaseTransaction, userId: string): Promise<boolean> {
  const paid = await db.payment.findFirst({
    where: { userId, status: { in: ['succeeded', 'partially_refunded', 'refunded'] } },
    select: { id: true },
  });
  return paid !== null;
}

/** The user's lowest free slot of a coupon (1..limit), or null when every slot is held. */
async function freeSlotIn(
  db: DatabaseTransaction,
  couponId: string,
  userId: string,
  limit: number,
): Promise<number | null> {
  const held = await db.couponRedemption.findMany({
    where: { couponId, userId, status: { not: 'released' } },
    select: { userSlot: true },
  });
  const taken = new Set(held.map((h) => h.userSlot));
  for (let slot = 1; slot <= limit; slot += 1) if (!taken.has(slot)) return slot;
  return null;
}

interface Evaluation {
  coupon: CouponRow;
  price: CouponPrice;
  slot: number;
}

/** Every rule, in one place; throws {@link CouponRefused} with an internal reason. */
async function evaluateIn(
  db: DatabaseTransaction,
  userId: string,
  codeInput: string,
  target: CouponTarget,
  now: Date,
  lock: boolean,
): Promise<Evaluation> {
  const code = normalizeCouponCode(codeInput);
  if (code === null) throw new CouponRefused('malformed');
  const coupon = await couponByCodeIn(db, code, lock);
  if (!coupon) throw new CouponRefused('unknown');
  const terms = termsOf(coupon);
  if (!couponApplies(terms, target)) throw new CouponRefused('not_applicable');
  if (!withinValidity(terms, now)) throw new CouponRefused('outside_validity');
  const offered = await offeredPriceIn(db, target);
  if (offered === null) throw new CouponRefused('price_not_offered');
  if (coupon.max_redemptions !== null && coupon.claimed_count >= coupon.max_redemptions) {
    throw new CouponRefused('exhausted');
  }
  const slot = await freeSlotIn(db, coupon.id, userId, coupon.per_user_limit);
  if (slot === null) throw new CouponRefused('per_user_limit');
  if (coupon.first_time_only && (await hasPaidIn(db, userId))) {
    throw new CouponRefused('not_first_payment');
  }
  const price = priceWithCoupon(terms, offered, target.currency);
  if (price.discountMinor <= 0n) throw new CouponRefused('no_discount');
  return { coupon, price, slot };
}

const reservationOf = (
  row: {
    id: string;
    couponId: string;
    status: string;
    priceMinor: bigint;
    discountMinor: bigint;
    amountMinor: bigint;
    currency: string;
    expiresAt: Date;
  },
  code: string,
): CouponReservation => ({
  redemptionId: row.id,
  couponId: row.couponId,
  code,
  status: row.status as CouponRedemptionStatus,
  priceMinor: row.priceMinor,
  discountMinor: row.discountMinor,
  amountMinor: row.amountMinor,
  currency: row.currency as PlanCurrency,
  expiresAt: row.expiresAt,
});

/**
 * Reserves a coupon for one checkout, inside the caller's transaction (see the file comment).
 * Throws `COUPON_INVALID` / `IDEMPOTENCY_KEY_REUSED` ({@link ApiException}). The caller must
 * charge exactly `amountMinor`, store the payment with the same `idempotencyKey`, and call
 * {@link attachCouponPaymentIn} in the transaction that writes the payment row.
 */
export async function reserveCouponIn(
  tx: DatabaseTransaction,
  input: CouponReserveInput,
): Promise<CouponReservation> {
  const now = input.now ?? new Date();
  const target: CouponTarget = {
    planKey: input.planKey,
    interval: input.interval,
    currency: input.currency,
  };
  try {
    const code = normalizeCouponCode(input.code);
    if (code === null) throw new CouponRefused('malformed');
    // Lock first (serialises every reservation of this coupon), then look at the key: a
    // concurrent request with the same key sees the committed row here.
    const locked = await couponByCodeIn(tx, code, true);
    if (!locked) throw new CouponRefused('unknown');
    const existing = await tx.couponRedemption.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
    });
    if (existing) {
      const same =
        existing.userId === input.userId &&
        existing.couponId === locked.id &&
        existing.planKey === target.planKey &&
        existing.interval === target.interval &&
        existing.currency === target.currency;
      if (!same) throw couponKeyReusedError();
      if (existing.status === 'released') throw new CouponRefused('released');
      return reservationOf(existing, locked.code);
    }
    const { coupon, price, slot } = await evaluateIn(tx, input.userId, code, target, now, false);
    const row = await tx.couponRedemption.create({
      data: {
        couponId: coupon.id,
        userId: input.userId,
        idempotencyKey: input.idempotencyKey,
        status: 'reserved',
        userSlot: slot,
        planKey: target.planKey,
        interval: target.interval,
        currency: target.currency,
        priceMinor: price.priceMinor,
        discountMinor: price.discountMinor,
        amountMinor: price.amountMinor,
        expiresAt: new Date(now.getTime() + COUPON_POLICY.reservationTtlMs),
      },
    });
    return reservationOf(row, coupon.code);
  } catch (error) {
    throw mapCouponDatabaseError(error);
  }
}

/**
 * Links the reservation of `idempotencyKey` to the payment the checkout just wrote (same
 * transaction). Returns false when there is no live reservation for that key and user (the
 * checkout must then not charge the discounted amount).
 */
export async function attachCouponPaymentIn(
  tx: DatabaseTransaction,
  input: { idempotencyKey: string; paymentId: string; userId: string },
): Promise<boolean> {
  const rows = await tx.$queryRaw<{ id: string }[]>`
    UPDATE coupon_redemptions SET payment_id = ${input.paymentId}::uuid, updated_at = now()
    WHERE idempotency_key = ${input.idempotencyKey} AND user_id = ${input.userId}::uuid
      AND status = 'reserved' AND (payment_id IS NULL OR payment_id = ${input.paymentId}::uuid)
    RETURNING id`;
  return rows.length === 1;
}

/**
 * Releases a reservation the checkout gave up on (provider error, user canceled before paying).
 * Idempotent; a redeemed coupon is never released.
 */
export async function releaseCouponReservationIn(
  tx: DatabaseTransaction,
  idempotencyKey: string,
  now: Date = new Date(),
): Promise<boolean> {
  const done = await tx.couponRedemption.updateMany({
    where: { idempotencyKey, status: 'reserved' },
    data: { status: 'released', releasedAt: now, releaseReason: 'canceled' },
  });
  return done.count === 1;
}

const SUCCEEDED = new Set(['succeeded', 'partially_refunded', 'refunded']);
const FAILED = new Set(['declined', 'canceled']);

/**
 * Applies a payment's settled status to its coupon redemption, inside the transaction that moved
 * the payment (webhook processing, reconciliation, return callback). Found by `payment_id`, or by
 * the payment's idempotency key when the checkout did not link it. Success → `redeemed` (a later
 * refund keeps it redeemed: the coupon was used, ROADMAP #71); declined / canceled → `released`.
 * A pending status changes nothing. Returns what happened, or null.
 */
export async function settleCouponForPaymentIn(
  tx: DatabaseTransaction,
  paymentId: string,
  status: string,
  now: Date,
  logger?: Pick<Logger, 'warn'>,
): Promise<'redeemed' | 'released' | null> {
  if (!SUCCEEDED.has(status) && !FAILED.has(status)) return null;
  const rows = await tx.$queryRaw<{ id: string; status: string; payment_id: string | null }[]>`
    SELECT r.id, r.status, r.payment_id FROM coupon_redemptions r
    JOIN payments p ON p.id = ${paymentId}::uuid
    WHERE r.payment_id = p.id OR (r.payment_id IS NULL AND r.idempotency_key = p.idempotency_key)
    FOR UPDATE OF r`;
  const row = rows[0];
  if (!row) return null;
  if (row.status !== 'reserved') {
    if (SUCCEEDED.has(status) && row.status === 'released') {
      // The reservation expired before the payment was linked; the payment is honoured but the
      // place is not taken back (no over-redemption). Reported for a human (ADR-0081 §5).
      logger?.warn({ msg: 'coupon reservation released before its payment succeeded', paymentId });
    }
    return null;
  }
  if (SUCCEEDED.has(status)) {
    await tx.couponRedemption.update({
      where: { id: row.id },
      data: { status: 'redeemed', redeemedAt: now, paymentId },
    });
    return 'redeemed';
  }
  await tx.couponRedemption.update({
    where: { id: row.id },
    data: { status: 'released', releasedAt: now, releaseReason: 'payment_failed', paymentId },
  });
  return 'released';
}

/**
 * Hourly (from the payments reconciliation): releases reservations that never got a payment row
 * within the TTL, and any still reserved behind a declined / canceled payment (a safety net for
 * a status moved outside the settlement paths). Reservations whose payment is still pending are
 * kept until it settles. Returns how many were released.
 */
export async function releaseExpiredCouponReservations(
  db: PrismaService | DatabaseTransaction,
  now: Date,
): Promise<number> {
  const expired = await db.$executeRaw`
    UPDATE coupon_redemptions r
    SET status = 'released', released_at = ${now}, release_reason = 'expired', updated_at = ${now}
    WHERE r.status = 'reserved' AND r.expires_at <= ${now} AND r.payment_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.idempotency_key = r.idempotency_key)`;
  const failed = await db.$executeRaw`
    UPDATE coupon_redemptions r
    SET status = 'released', released_at = ${now}, release_reason = 'payment_failed',
        payment_id = p.id, updated_at = ${now}
    FROM payments p
    WHERE r.status = 'reserved'
      AND (p.id = r.payment_id OR (r.payment_id IS NULL AND p.idempotency_key = r.idempotency_key))
      AND p.status IN ('declined', 'canceled')`;
  return expired + failed;
}

@Injectable()
export class CouponService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * The discounted price of an offered plan price with a coupon, without reserving anything
   * (the limits are re-checked under lock by {@link reserveCouponIn}).
   */
  async quote(
    userId: string,
    codeInput: string,
    target: CouponTarget,
    now: Date = new Date(),
  ): Promise<CouponQuote> {
    try {
      const { coupon, price } = await evaluateIn(
        this.prisma,
        userId,
        codeInput,
        target,
        now,
        false,
      );
      return {
        code: coupon.code,
        planKey: target.planKey,
        interval: target.interval,
        currency: target.currency,
        priceMinor: Number(price.priceMinor),
        discountMinor: Number(price.discountMinor),
        amountMinor: Number(price.amountMinor),
        minimumApplied: price.minimumApplied,
      };
    } catch (error) {
      throw mapCouponDatabaseError(error);
    }
  }

  /** {@link reserveCouponIn} in its own transaction (tests, and a checkout without one). */
  reserve(input: CouponReserveInput): Promise<CouponReservation> {
    // Reservations of one coupon queue on its row lock; give them room to wait.
    return this.prisma.$transaction((tx) => reserveCouponIn(tx, input), {
      maxWait: 10_000,
      timeout: 15_000,
    });
  }
}
