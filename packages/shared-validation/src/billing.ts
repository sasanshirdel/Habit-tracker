import { z } from 'zod';

// Mirrors `@habit/shared-types` (COUPON_CODE_PATTERN, PLAN_CURRENCIES, PLAN_PRICE_INTERVALS); the
// API's billing test asserts they stay equal (this package does not depend on shared-types).
const COUPON_CODE_PATTERN = /^[A-Z0-9]{4,32}$/;
const PLAN_CURRENCIES = ['IRR', 'USD'] as const;
const PLAN_PRICE_INTERVALS = ['month', 'year', 'lifetime'] as const;

/**
 * Input rules of coupons (backlog P9-09, ADR-0081), shared by the API and the web client.
 */
export const COUPON_VALIDATION_LIMITS = { codeInputMaxLength: 64 } as const;
export const COUPON_CODE_RULE = COUPON_CODE_PATTERN;
export const COUPON_PRICE_INTERVALS = PLAN_PRICE_INTERVALS;
export const COUPON_CURRENCIES = PLAN_CURRENCIES;

const PERSIAN_DIGITS = '۰۱۲۳۴۵۶۷۸۹';
const ARABIC_DIGITS = '٠١٢٣٤٥٦٧٨٩';

/**
 * The stored form of a code: NFKC, Persian / Arabic-Indic digits as ASCII, spaces, hyphens and
 * underscores removed, upper case. Codes are compared only in this form (case-insensitive
 * uniqueness). Returns null when the result is not 4–32 ASCII letters or digits.
 */
export function normalizeCouponCode(input: string): string | null {
  if (input.length > COUPON_VALIDATION_LIMITS.codeInputMaxLength) return null;
  let s = input.normalize('NFKC');
  s = s.replace(/[۰-۹٠-٩]/g, (d) => {
    const p = PERSIAN_DIGITS.indexOf(d);
    return String(p >= 0 ? p : ARABIC_DIGITS.indexOf(d));
  });
  s = s.replace(/[\s_-]+/g, '').toUpperCase();
  return COUPON_CODE_PATTERN.test(s) ? s : null;
}

/** `POST /billing/coupons/validate`. The code's format is not validated here (uniform 422). */
export const couponValidateSchema = z.strictObject({
  code: z.string().min(1).max(COUPON_VALIDATION_LIMITS.codeInputMaxLength),
  planKey: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/),
  interval: z.enum(PLAN_PRICE_INTERVALS),
  currency: z.enum(PLAN_CURRENCIES),
});
export type CouponValidateRequest = z.output<typeof couponValidateSchema>;

/**
 * `POST /billing/checkout` (backlog P9-08, ADR-0082). `checkoutKey` is a fresh UUID per checkout
 * attempt (the client makes one per press of "Pay"); the server derives the payment's
 * idempotency key from it and the user. The amount is never sent: the server prices it.
 */
export const checkoutStartSchema = z.strictObject({
  planKey: z.string().regex(/^[a-z][a-z0-9_]{1,31}$/),
  interval: z.enum(PLAN_PRICE_INTERVALS),
  currency: z.enum(PLAN_CURRENCIES),
  couponCode: z.string().min(1).max(COUPON_VALIDATION_LIMITS.codeInputMaxLength).optional(),
  checkoutKey: z.uuid(),
});
export type CheckoutStartRequest = z.output<typeof checkoutStartSchema>;
