import { describe, expect, it } from 'vitest';
import { checkoutStartSchema, couponValidateSchema, normalizeCouponCode } from './billing.js';

describe('normalizeCouponCode (P9-09, ADR-0081)', () => {
  it('upper-cases and strips spaces, hyphens and underscores', () => {
    expect(normalizeCouponCode('  spring-2027 ')).toBe('SPRING2027');
    expect(normalizeCouponCode('Spring_20 27')).toBe('SPRING2027');
    expect(normalizeCouponCode('spring2027')).toBe(normalizeCouponCode('SPRING2027'));
  });

  it('reads Persian and Arabic-Indic digits as ASCII and applies NFKC', () => {
    expect(normalizeCouponCode('NOWRUZ۱۴۰۶')).toBe('NOWRUZ1406');
    expect(normalizeCouponCode('EID٢٠٢٧')).toBe('EID2027');
    expect(normalizeCouponCode('ＳＡＬＥ２０')).toBe('SALE20');
  });

  it('refuses codes that are too short, too long or not ASCII letters and digits', () => {
    expect(normalizeCouponCode('ab1')).toBeNull();
    expect(normalizeCouponCode('A'.repeat(33))).toBeNull();
    expect(normalizeCouponCode('X'.repeat(65))).toBeNull();
    expect(normalizeCouponCode('تخفیف۲۰')).toBeNull();
    expect(normalizeCouponCode('SALE%20')).toBeNull();
    expect(normalizeCouponCode('')).toBeNull();
  });
});

describe('couponValidateSchema', () => {
  const ok = { code: 'SPRING2027', planKey: 'pro', interval: 'month', currency: 'USD' };
  it('accepts a well-formed request and rejects unknown fields and values', () => {
    expect(couponValidateSchema.safeParse(ok).success).toBe(true);
    expect(couponValidateSchema.safeParse({ ...ok, userId: 'x' }).success).toBe(false);
    expect(couponValidateSchema.safeParse({ ...ok, currency: 'EUR' }).success).toBe(false);
    expect(couponValidateSchema.safeParse({ ...ok, interval: 'week' }).success).toBe(false);
    expect(couponValidateSchema.safeParse({ ...ok, code: '' }).success).toBe(false);
    expect(couponValidateSchema.safeParse({ ...ok, planKey: 'Pro' }).success).toBe(false);
  });
});

describe('checkoutStartSchema (P9-08)', () => {
  const ok = {
    planKey: 'pro',
    interval: 'month',
    currency: 'IRR',
    checkoutKey: '0190f3c2-6c1a-7b2e-9a51-3c8d2f4e5a6b',
  };
  it('accepts a checkout with or without a coupon', () => {
    expect(checkoutStartSchema.safeParse(ok).success).toBe(true);
    expect(checkoutStartSchema.safeParse({ ...ok, couponCode: 'spring-2027' }).success).toBe(true);
  });
  it('never takes an amount, and rejects bad keys and values', () => {
    expect(checkoutStartSchema.safeParse({ ...ok, amountMinor: 1 }).success).toBe(false);
    expect(checkoutStartSchema.safeParse({ ...ok, checkoutKey: 'abc' }).success).toBe(false);
    expect(checkoutStartSchema.safeParse({ ...ok, currency: 'EUR' }).success).toBe(false);
    expect(checkoutStartSchema.safeParse({ ...ok, couponCode: '' }).success).toBe(false);
    const { checkoutKey: _omit, ...withoutKey } = ok;
    expect(checkoutStartSchema.safeParse(withoutKey).success).toBe(false);
  });
});
