import {
  COUPON_ROUNDING_UNIT,
  PROVIDER_MINIMUM_MINOR,
  type PlanCurrency,
  type PlanPriceInterval,
} from '@habit/shared-types';

/**
 * Coupon pricing (backlog P9-09, ADR-0081 §4) — pure and deterministic, so the quote the user
 * sees, the reservation and the amount sent to the provider are always the same number.
 *
 * 1. Raw discount: `floor(price × percent / 100)` for a percentage, the coupon's amount for the
 *    currency for a fixed coupon (a fixed coupon without an amount in that currency does not
 *    apply).
 * 2. Never more than the price, then rounded **down** to the currency's unit
 *    (`COUPON_ROUNDING_UNIT`: 10 rials = one Toman for IRR, 1 cent for USD). Rounding down means
 *    the customer never gets more than the stated discount and a whole-Toman price stays whole.
 * 3. Never below zero, and never below the provider minimum (`PROVIDER_MINIMUM_MINOR`: Zarinpal
 *    10,000 rials, Stripe 50 cents): a discounted amount under the minimum — including zero — is
 *    raised to `min(price, minimum)` and `minimumApplied` is set. So no coupon grants a plan
 *    without a payment (100% coupons are an owner decision, ROADMAP #71).
 *
 * BigInt throughout: IRR prices exceed 2^31 and percentages of them must not lose precision.
 */

export interface CouponTerms {
  kind: 'percent' | 'fixed';
  percentOff: number | null;
  amountOffIrr: bigint | null;
  amountOffUsd: bigint | null;
  planKeys: readonly string[];
  intervals: readonly string[];
  validFrom: Date | null;
  validUntil: Date | null;
  active: boolean;
}

export interface CouponPrice {
  priceMinor: bigint;
  discountMinor: bigint;
  amountMinor: bigint;
  minimumApplied: boolean;
}

/** The fixed amount a coupon takes off in `currency`, or null when it has none for it. */
export function fixedAmountFor(terms: CouponTerms, currency: PlanCurrency): bigint | null {
  return currency === 'IRR' ? terms.amountOffIrr : terms.amountOffUsd;
}

/** Whether the coupon applies to this plan, interval and currency (validity window aside). */
export function couponApplies(
  terms: CouponTerms,
  target: { planKey: string; interval: PlanPriceInterval; currency: PlanCurrency },
): boolean {
  if (!terms.active) return false;
  if (terms.planKeys.length > 0 && !terms.planKeys.includes(target.planKey)) return false;
  if (terms.intervals.length > 0 && !terms.intervals.includes(target.interval)) return false;
  if (terms.kind === 'fixed' && fixedAmountFor(terms, target.currency) === null) return false;
  if (terms.kind === 'percent' && (terms.percentOff === null || terms.percentOff < 1)) return false;
  return true;
}

/** `YYYY-MM-DD` of an instant in UTC. */
export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * Whether `now` falls inside the coupon's validity window: inclusive UTC calendar days
 * (`validFrom` 00:00 UTC through the end of `validUntil` UTC). Null bounds are open.
 */
export function withinValidity(terms: CouponTerms, now: Date): boolean {
  const today = utcDay(now);
  if (terms.validFrom && utcDay(terms.validFrom) > today) return false;
  if (terms.validUntil && utcDay(terms.validUntil) < today) return false;
  return true;
}

/** The discounted price (steps 1–3 above). `priceMinor` must be a non-negative integer. */
export function priceWithCoupon(
  terms: Pick<CouponTerms, 'kind' | 'percentOff' | 'amountOffIrr' | 'amountOffUsd'>,
  priceMinor: bigint,
  currency: PlanCurrency,
): CouponPrice {
  if (priceMinor < 0n) throw new RangeError('price must not be negative');
  const unit = BigInt(COUPON_ROUNDING_UNIT[currency]);
  let raw: bigint;
  if (terms.kind === 'percent') {
    const pct = BigInt(Math.max(0, Math.min(100, Math.trunc(terms.percentOff ?? 0))));
    raw = (priceMinor * pct) / 100n; // BigInt division truncates = floor for non-negatives.
  } else {
    raw = (currency === 'IRR' ? terms.amountOffIrr : terms.amountOffUsd) ?? 0n;
    if (raw < 0n) raw = 0n;
  }
  let discount = raw > priceMinor ? priceMinor : raw;
  discount = (discount / unit) * unit;
  let amount = priceMinor - discount;
  let minimumApplied = false;
  const minimum = BigInt(PROVIDER_MINIMUM_MINOR[currency]);
  if (discount > 0n && amount < minimum) {
    const floor = priceMinor < minimum ? priceMinor : minimum;
    amount = floor;
    discount = priceMinor - amount;
    minimumApplied = true;
  }
  return { priceMinor, discountMinor: discount, amountMinor: amount, minimumApplied };
}
