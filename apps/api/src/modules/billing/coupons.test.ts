import { describe, expect, it } from 'vitest';
import {
  API_ERROR_CODES,
  COUPON_CODE_PATTERN,
  COUPON_ROUNDING_UNIT,
  PLAN_CURRENCIES,
  PLAN_PRICE_INTERVALS,
  PROVIDER_MINIMUM_MINOR,
} from '@habit/shared-types';
import {
  COUPON_CODE_RULE,
  COUPON_CURRENCIES,
  COUPON_PRICE_INTERVALS,
} from '@habit/shared-validation';
import { couponCreateSchema } from './coupon-admin.js';
import {
  couponApplies,
  priceWithCoupon,
  withinValidity,
  type CouponTerms,
} from './coupon-pricing.js';
import { couponInvalidError, mapCouponDatabaseError } from './coupon.service.js';
import { CouponCliUsageError, parseCouponCommand } from './coupons.cli.js';

// Backlog P9-09 (ADR-0081): coupon pricing, applicability, validity, admin input and the CLI.

const percent = (p: number) =>
  ({ kind: 'percent', percentOff: p, amountOffIrr: null, amountOffUsd: null }) as const;
const fixed = (irr: bigint | null, usd: bigint | null) =>
  ({ kind: 'fixed', percentOff: null, amountOffIrr: irr, amountOffUsd: usd }) as const;

const terms = (over: Partial<CouponTerms> = {}): CouponTerms => ({
  ...percent(20),
  planKeys: [],
  intervals: [],
  validFrom: null,
  validUntil: null,
  active: true,
  ...over,
});

describe('priceWithCoupon', () => {
  it('takes a percentage off, rounding the discount down to whole cents', () => {
    expect(priceWithCoupon(percent(20), 499n, 'USD')).toEqual({
      priceMinor: 499n,
      discountMinor: 99n, // 99.8 → 99
      amountMinor: 400n,
      minimumApplied: false,
    });
    expect(priceWithCoupon(percent(33), 3999n, 'USD').discountMinor).toBe(1319n); // 1319.67
  });

  it('rounds IRR discounts down to whole Toman (10 rials), so whole-Toman prices stay whole', () => {
    const p = priceWithCoupon(percent(15), 3_000_010n, 'IRR');
    expect(p.discountMinor).toBe(450_000n); // 450,001.5 → 450,000
    expect(p.amountMinor % 10n).toBe(0n);
    expect(priceWithCoupon(percent(7), 30_000_000n, 'IRR')).toMatchObject({
      discountMinor: 2_100_000n,
      amountMinor: 27_900_000n,
    });
  });

  it('handles large IRR prices without precision loss', () => {
    const big = 9_000_000_000_000_010n;
    expect(priceWithCoupon(percent(10), big, 'IRR').discountMinor).toBe(900_000_000_000_000n);
  });

  it('takes a fixed amount per currency, rounded down to the unit', () => {
    expect(priceWithCoupon(fixed(500_005n, 100n), 3_000_000n, 'IRR').discountMinor).toBe(500_000n);
    expect(priceWithCoupon(fixed(null, 100n), 499n, 'USD')).toMatchObject({
      discountMinor: 100n,
      amountMinor: 399n,
    });
    expect(priceWithCoupon(fixed(null, 100n), 3_000_000n, 'IRR').discountMinor).toBe(0n);
  });

  it('never goes below zero and raises an amount under the provider minimum to it', () => {
    // Fixed amount larger than the price: not negative, not free — the Stripe minimum.
    expect(priceWithCoupon(fixed(null, 10_000n), 499n, 'USD')).toEqual({
      priceMinor: 499n,
      discountMinor: 449n,
      amountMinor: 50n,
      minimumApplied: true,
    });
    // 99% of 4.99 = 0.05 → raised to 0.50.
    expect(priceWithCoupon(percent(99), 499n, 'USD')).toMatchObject({
      amountMinor: 50n,
      minimumApplied: true,
    });
    // IRR: the Zarinpal minimum, 10,000 rials.
    expect(priceWithCoupon(percent(99), 500_000n, 'IRR')).toMatchObject({
      amountMinor: 10_000n,
      discountMinor: 490_000n,
      minimumApplied: true,
    });
    expect(priceWithCoupon(percent(99), 3_000_000n, 'IRR')).toMatchObject({
      amountMinor: 30_000n,
      minimumApplied: false,
    });
    // 100% (the database allows it; the admin path refuses it until the owner decides).
    expect(priceWithCoupon(percent(100), 499n, 'USD').amountMinor).toBe(50n);
  });

  it('leaves a price already at or below the minimum untouched', () => {
    expect(priceWithCoupon(percent(50), 40n, 'USD')).toEqual({
      priceMinor: 40n,
      discountMinor: 0n,
      amountMinor: 40n,
      minimumApplied: true,
    });
    expect(priceWithCoupon(percent(50), 0n, 'USD')).toMatchObject({
      discountMinor: 0n,
      amountMinor: 0n,
      minimumApplied: false,
    });
    expect(() => priceWithCoupon(percent(10), -1n, 'USD')).toThrow(RangeError);
  });

  it('is deterministic: amount = price − discount, discount a multiple of the unit', () => {
    for (const currency of PLAN_CURRENCIES) {
      for (const pct of [1, 7, 13, 25, 50, 66, 99]) {
        for (const price of [999n, 4_990n, 39_990n, 3_000_000n, 30_000_000n]) {
          const a = priceWithCoupon(percent(pct), price, currency);
          const b = priceWithCoupon(percent(pct), price, currency);
          expect(a).toEqual(b);
          expect(a.amountMinor).toBe(price - a.discountMinor);
          expect(a.amountMinor >= 0n).toBe(true);
          if (!a.minimumApplied) {
            expect(a.discountMinor % BigInt(COUPON_ROUNDING_UNIT[currency])).toBe(0n);
          }
        }
      }
    }
  });
});

describe('couponApplies / withinValidity', () => {
  const target = { planKey: 'pro', interval: 'month', currency: 'USD' } as const;
  it('checks active, plan, interval and the currency of a fixed coupon', () => {
    expect(couponApplies(terms(), target)).toBe(true);
    expect(couponApplies(terms({ active: false }), target)).toBe(false);
    expect(couponApplies(terms({ planKeys: ['team'] }), target)).toBe(false);
    expect(couponApplies(terms({ planKeys: ['pro'] }), target)).toBe(true);
    expect(couponApplies(terms({ intervals: ['year'] }), target)).toBe(false);
    expect(couponApplies(terms({ ...fixed(10_000n, null) }), target)).toBe(false);
    expect(couponApplies(terms({ ...fixed(10_000n, null) }), { ...target, currency: 'IRR' })).toBe(
      true,
    );
  });

  it('treats validFrom / validUntil as inclusive UTC days', () => {
    const t = terms({
      validFrom: new Date('2027-01-01T00:00:00Z'),
      validUntil: new Date('2027-01-31T00:00:00Z'),
    });
    expect(withinValidity(t, new Date('2026-12-31T23:59:59Z'))).toBe(false);
    expect(withinValidity(t, new Date('2027-01-01T00:00:00Z'))).toBe(true);
    expect(withinValidity(t, new Date('2027-01-31T23:59:59Z'))).toBe(true);
    expect(withinValidity(t, new Date('2027-02-01T00:00:00Z'))).toBe(false);
    expect(withinValidity(terms(), new Date())).toBe(true);
  });
});

describe('shared rules', () => {
  it('keeps the shared-validation mirrors equal to shared-types', () => {
    expect(COUPON_CODE_RULE.source).toBe(COUPON_CODE_PATTERN.source);
    expect([...COUPON_CURRENCIES]).toEqual([...PLAN_CURRENCIES]);
    expect([...COUPON_PRICE_INTERVALS]).toEqual([...PLAN_PRICE_INTERVALS]);
    expect(PROVIDER_MINIMUM_MINOR).toEqual({ IRR: 10_000, USD: 50 });
    expect(API_ERROR_CODES).toContain('COUPON_INVALID');
  });

  it('answers every refusal with the same 422 COUPON_INVALID', () => {
    const e = couponInvalidError();
    expect(e.getStatus()).toBe(422);
    expect(e.code).toBe('COUPON_INVALID');
    expect(e.details).toBeUndefined();
    const other = new Error('boom');
    expect(mapCouponDatabaseError(other)).toBe(other);
  });
});

describe('couponCreateSchema', () => {
  it('requires exactly one of percent or fixed amounts, and refuses 100%', () => {
    expect(couponCreateSchema.safeParse({ code: 'SALE20', percentOff: 20 }).success).toBe(true);
    expect(couponCreateSchema.safeParse({ code: 'SALE', amountOffUsd: 100 }).success).toBe(true);
    expect(couponCreateSchema.safeParse({ code: 'SALE' }).success).toBe(false);
    expect(
      couponCreateSchema.safeParse({ code: 'SALE', percentOff: 10, amountOffUsd: 1 }).success,
    ).toBe(false);
    expect(couponCreateSchema.safeParse({ code: 'SALE', percentOff: 100 }).success).toBe(false);
    expect(couponCreateSchema.safeParse({ code: 'SALE', amountOffIrr: 10_005 }).success).toBe(
      false,
    );
    expect(
      couponCreateSchema.safeParse({
        code: 'SALE',
        percentOff: 10,
        validFrom: '2027-02-01',
        validUntil: '2027-01-01',
      }).success,
    ).toBe(false);
    expect(
      couponCreateSchema.safeParse({ code: 'SALE', percentOff: 10, intervals: ['week'] }).success,
    ).toBe(false);
  });
});

describe('parseCouponCommand', () => {
  it('parses create with every option', () => {
    expect(
      parseCouponCommand([
        'create',
        '--actor',
        'ops@example.test',
        '--code',
        'spring-27',
        '--percent',
        '20',
        '--plans',
        'pro',
        '--intervals',
        'month,year',
        '--valid-from',
        '2027-03-01',
        '--valid-until',
        '2027-03-31',
        '--max',
        '100',
        '--per-user',
        '1',
        '--first-time',
        '--description',
        'Nowruz',
      ]),
    ).toEqual({
      command: 'create',
      actor: 'ops@example.test',
      input: {
        code: 'spring-27',
        percentOff: 20,
        planKeys: ['pro'],
        intervals: ['month', 'year'],
        validFrom: '2027-03-01',
        validUntil: '2027-03-31',
        maxRedemptions: 100,
        perUserLimit: 1,
        firstTimeOnly: true,
        description: 'Nowruz',
      },
    });
  });

  it('parses list and deactivate, and refuses bad input', () => {
    expect(parseCouponCommand(['list'])).toEqual({ command: 'list' });
    expect(parseCouponCommand(['--', 'list'])).toEqual({ command: 'list' });
    expect(parseCouponCommand(['deactivate', '--actor', 'a', '--code', 'X1Y2'])).toEqual({
      command: 'deactivate',
      actor: 'a',
      code: 'X1Y2',
    });
    expect(parseCouponCommand([])).toEqual({ command: 'help' });
    expect(() => parseCouponCommand(['create', '--code', 'ABCD'])).toThrow(CouponCliUsageError);
    expect(() =>
      parseCouponCommand(['create', '--actor', 'a', '--code', 'ABCD', '--x', '1']),
    ).toThrow(/Unknown option/);
    expect(() =>
      parseCouponCommand(['create', '--actor', 'a', '--code', 'ABCD', '--percent', '1.5']),
    ).toThrow(/whole number/);
    expect(() => parseCouponCommand(['deactivate', '--actor'])).toThrow(/needs a value/);
  });
});
