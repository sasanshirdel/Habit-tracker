import { describe, expect, it } from 'vitest';
import {
  churnRate,
  defaultPeriod,
  divideHalfUp,
  fillDailySeries,
  paymentSuccessRate,
  periodRange,
  rateOf,
  recurringRevenue,
  utcDayStart,
  utcDaysBetween,
} from './admin-dashboard-metrics.js';
import { summariseAi, summarisePayments } from './admin-dashboard.service.js';

// Unit tests (P10-06 part 2, issue #92 "unit tests for financial metrics"): the dashboard's
// arithmetic on fixtures, each expected value worked out by hand from docs/admin-dashboard-metrics.md.

/** The rate of an available metric (throws on unavailable, so a wrong status fails loudly). */
function rate(metric: ReturnType<typeof rateOf>): number {
  if (metric.status !== 'ok') throw new Error('unavailable');
  return metric.rate;
}

describe('rateOf', () => {
  it('rounds half-up to four decimals and keeps the counts', () => {
    expect(rateOf(1, 3)).toEqual({ status: 'ok', numerator: 1, denominator: 3, rate: 0.3333 });
    expect(rate(rateOf(2, 3))).toBe(0.6667);
    // 1 / 8 = 0.125 exactly; 1 / 16000 = 0.0000625 → 0.0001 (half-up)
    expect(rate(rateOf(1, 8))).toBe(0.125);
    expect(rate(rateOf(1, 16_000))).toBe(0.0001);
    expect(rate(rateOf(1, 20_001))).toBe(0);
    expect(rate(rateOf(0, 5))).toBe(0);
    expect(rate(rateOf(5, 5))).toBe(1);
  });

  it('is unavailable with a zero denominator, never 0 % or NaN', () => {
    expect(rateOf(0, 0)).toEqual({
      status: 'unavailable',
      reason: 'no_denominator',
      numerator: 0,
      denominator: 0,
    });
  });

  it('refuses impossible counts', () => {
    expect(() => rateOf(3, 2)).toThrow(RangeError);
    expect(() => rateOf(-1, 2)).toThrow(RangeError);
    expect(() => rateOf(0.5, 2)).toThrow(RangeError);
  });
});

describe('divideHalfUp', () => {
  it('rounds the remainder half-up in BigInt', () => {
    expect(divideHalfUp(11n, 12n)).toBe(1n); // 0.9167
    expect(divideHalfUp(6n, 12n)).toBe(1n); // 0.5 → 1
    expect(divideHalfUp(5n, 12n)).toBe(0n); // 0.4167
    expect(divideHalfUp(0n, 12n)).toBe(0n);
    expect(() => divideHalfUp(-1n, 12n)).toThrow(RangeError);
  });
});

describe('recurringRevenue (MRR / ARR)', () => {
  it('normalises yearly to monthly per currency and never adds currencies together', () => {
    const result = recurringRevenue([
      // 3 monthly USD subscribers at $4.99 = 1497 cents
      { currency: 'USD', interval: 'month', subscribers: 3, amountMinor: 1497n },
      // 2 yearly USD at $49.99 = 9998 cents → 9998 / 12 = 833.17 → 833
      { currency: 'USD', interval: 'year', subscribers: 2, amountMinor: 9998n },
      // 4 monthly IRR at 2,500,000 rials = 10,000,000
      { currency: 'IRR', interval: 'month', subscribers: 4, amountMinor: 10_000_000n },
      // 1 yearly IRR at 25,000,000 rials → 2,083,333.33 → 2,083,333
      { currency: 'IRR', interval: 'year', subscribers: 1, amountMinor: 25_000_000n },
      { currency: 'IRR', interval: 'lifetime', subscribers: 2, amountMinor: 90_000_000n },
      { currency: 'USD', interval: null, subscribers: 1, amountMinor: 499n },
    ]);
    expect(result).toEqual([
      {
        currency: 'IRR',
        recurringSubscribers: 5,
        mrrMinor: '12083333',
        arrMinor: '145000000', // 12 × 10,000,000 + 25,000,000 (exact, not 12 × MRR)
        lifetimeCustomers: 2,
        unknownIntervalSubscribers: 0,
      },
      {
        currency: 'USD',
        recurringSubscribers: 5,
        mrrMinor: '2330', // 1497 + 833
        arrMinor: '27962', // 12 × 1497 + 9998
        lifetimeCustomers: 0,
        unknownIntervalSubscribers: 1,
      },
    ]);
  });

  it('rounds the yearly share once per currency, not per subscriber', () => {
    // Two yearly subscribers at 18 cents: per subscriber 1.5 → 2 each = 4; summed 36 / 12 = 3.
    const [usd] = recurringRevenue([
      { currency: 'USD', interval: 'year', subscribers: 2, amountMinor: 36n },
    ]);
    expect(usd?.mrrMinor).toBe('3');
    expect(usd?.arrMinor).toBe('36');
  });

  it('keeps amounts beyond 2^53 exact (large IRR totals)', () => {
    const big = 9_007_199_254_740_993n; // 2^53 + 1
    const [irr] = recurringRevenue([
      { currency: 'IRR', interval: 'month', subscribers: 1, amountMinor: big },
    ]);
    expect(irr?.mrrMinor).toBe('9007199254740993');
    expect(irr?.arrMinor).toBe((big * 12n).toString());
  });

  it('is empty without paying subscribers and refuses negative groups', () => {
    expect(recurringRevenue([])).toEqual([]);
    expect(() =>
      recurringRevenue([{ currency: 'USD', interval: 'month', subscribers: -1, amountMinor: 0n }]),
    ).toThrow(RangeError);
  });
});

describe('churnRate', () => {
  it('is churned subscribers over subscribers at the start of the period', () => {
    expect(churnRate(40, 3)).toEqual({ status: 'ok', numerator: 3, denominator: 40, rate: 0.075 });
    expect(churnRate(0, 0).status).toBe('unavailable');
  });
});

describe('paymentSuccessRate and summarisePayments', () => {
  it('counts refunded payments as paid, leaves pending out, and sums per currency', () => {
    const summary = summarisePayments([
      {
        provider: 'stripe',
        currency: 'USD',
        status: 'succeeded',
        n: 7,
        amount: '3493',
        refunded: '0',
      },
      {
        provider: 'stripe',
        currency: 'USD',
        status: 'refunded',
        n: 1,
        amount: '499',
        refunded: '499',
      },
      {
        provider: 'stripe',
        currency: 'USD',
        status: 'declined',
        n: 2,
        amount: '998',
        refunded: '0',
      },
      {
        provider: 'zarinpal',
        currency: 'IRR',
        status: 'succeeded',
        n: 3,
        amount: '7500000',
        refunded: '0',
      },
      {
        provider: 'zarinpal',
        currency: 'IRR',
        status: 'partially_refunded',
        n: 1,
        amount: '2500000',
        refunded: '1000000',
      },
      {
        provider: 'zarinpal',
        currency: 'IRR',
        status: 'canceled',
        n: 4,
        amount: '10000000',
        refunded: '0',
      },
      {
        provider: 'zarinpal',
        currency: 'IRR',
        status: 'pending',
        n: 2,
        amount: '5000000',
        refunded: '0',
      },
    ]);
    // paid = 7 + 1 + 3 + 1 = 12; failed = 2 + 4 = 6 → 12 / 18 = 0.6667
    expect(summary.successRate).toEqual({
      status: 'ok',
      numerator: 12,
      denominator: 18,
      rate: 0.6667,
    });
    expect(summary.pending).toBe(2);
    expect(summary.byProvider).toEqual([
      {
        provider: 'stripe',
        successRate: { status: 'ok', numerator: 8, denominator: 10, rate: 0.8 },
        pending: 0,
      },
      {
        provider: 'zarinpal',
        successRate: { status: 'ok', numerator: 4, denominator: 8, rate: 0.5 },
        pending: 2,
      },
    ]);
    expect(summary.paidMinor).toEqual([
      { currency: 'IRR', amountMinor: '10000000' },
      { currency: 'USD', amountMinor: '3992' },
    ]);
    expect(summary.refundedMinor).toEqual([
      { currency: 'IRR', amountMinor: '1000000' },
      { currency: 'USD', amountMinor: '499' },
    ]);
    expect(paymentSuccessRate({ paid: 0, failed: 0 }).status).toBe('unavailable');
  });

  it('only pending payments leave the rate unavailable', () => {
    const summary = summarisePayments([
      { provider: 'fake', currency: 'USD', status: 'pending', n: 3, amount: '1497', refunded: '0' },
    ]);
    expect(summary.successRate.status).toBe('unavailable');
    expect(summary.paidMinor).toEqual([]);
  });
});

describe('summariseAi', () => {
  it('counts every request, settles tokens and cost of finished calls only, per currency', () => {
    const ai = summariseAi(
      [
        {
          provider: 'fake',
          currency: 'USD',
          status: 'succeeded',
          n: 10,
          input: '1000',
          output: '500',
          total: '1500',
          cost: '3000',
        },
        {
          provider: 'fake',
          currency: 'USD',
          status: 'failed',
          n: 2,
          input: '100',
          output: '0',
          total: '100',
          cost: '0',
        },
        {
          provider: 'fake',
          currency: 'USD',
          status: 'reserved',
          n: 1,
          input: '0',
          output: '0',
          total: '0',
          cost: '900',
        },
        {
          provider: 'fake',
          currency: 'USD',
          status: 'blocked_quota',
          n: 3,
          input: '0',
          output: '0',
          total: '0',
          cost: '0',
        },
        {
          provider: 'none',
          currency: 'USD',
          status: 'blocked_budget',
          n: 1,
          input: '0',
          output: '0',
          total: '0',
          cost: '0',
        },
      ],
      4,
    );
    expect(ai).toEqual({
      requests: 17,
      succeeded: 10,
      failed: 2,
      blocked: 4,
      users: 4,
      inputTokens: '1100',
      outputTokens: '500',
      totalTokens: '1600',
      costMicros: [{ currency: 'USD', amountMicros: '3000' }],
      errorRate: { status: 'ok', numerator: 2, denominator: 12, rate: 0.1667 },
      providers: ['fake', 'none'],
    });
  });
});

describe('UTC periods', () => {
  it('reads inclusive days as a half-open UTC range', () => {
    const range = periodRange('2026-03-01', '2026-03-31');
    expect(range.startsAt.toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect(range.endsAt.toISOString()).toBe('2026-04-01T00:00:00.000Z');
    expect(utcDaysBetween('2028-02-28', '2028-03-01')).toEqual([
      '2028-02-28',
      '2028-02-29',
      '2028-03-01',
    ]);
    expect(() => utcDayStart('2026-02-30')).toThrow(RangeError);
  });

  it('fills missing days with zero and defaults to the 30 days ending today', () => {
    expect(fillDailySeries('2026-01-01', '2026-01-03', [{ day: '2026-01-02', count: 4 }])).toEqual([
      { day: '2026-01-01', count: 0 },
      { day: '2026-01-02', count: 4 },
      { day: '2026-01-03', count: 0 },
    ]);
    expect(defaultPeriod(new Date('2026-12-12T23:59:00Z'))).toEqual({
      from: '2026-11-13',
      to: '2026-12-12',
    });
  });
});
