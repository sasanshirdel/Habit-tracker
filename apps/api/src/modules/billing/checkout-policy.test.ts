import type { PlanAssignmentStatus } from '@habit/shared-types';
import { describe, expect, it } from 'vitest';
import { addInterval, decideCheckout, type CheckoutContext } from './checkout-policy.js';

const NOW = new Date('2027-01-31T10:00:00.000Z');
const ctx = (over: Partial<CheckoutContext> = {}): CheckoutContext => ({
  current: null,
  providerSubscription: false,
  lastPaidCurrency: null,
  target: { planKey: 'pro', interval: 'month', currency: 'IRR' },
  now: NOW,
  ...over,
});
const sub = (
  status: PlanAssignmentStatus,
  endsAt: Date | null = new Date('2027-02-10T00:00:00.000Z'),
) => ({ status, planKey: 'pro', endsAt });

describe('addInterval (P9-08, ADR-0082)', () => {
  it('adds calendar months and years in UTC, clamping short months', () => {
    expect(addInterval(NOW, 'month')?.toISOString()).toBe('2027-02-28T10:00:00.000Z');
    expect(addInterval(new Date('2028-01-31T00:00:00Z'), 'month')?.toISOString()).toBe(
      '2028-02-29T00:00:00.000Z',
    );
    expect(addInterval(new Date('2027-12-15T23:59:59.999Z'), 'month')?.toISOString()).toBe(
      '2028-01-15T23:59:59.999Z',
    );
    expect(addInterval(new Date('2028-02-29T00:00:00Z'), 'year')?.toISOString()).toBe(
      '2029-02-28T00:00:00.000Z',
    );
    expect(addInterval(NOW, 'lifetime')).toBeNull();
  });
});

describe('decideCheckout (P9-08, ADR-0082)', () => {
  it('a first purchase (no subscription or a trial) activates from now', () => {
    for (const current of [null, sub('trial')]) {
      expect(decideCheckout(ctx({ current }))).toEqual({
        ok: true,
        purpose: 'initial',
        periodEnd: addInterval(NOW, 'month'),
      });
    }
    const life = decideCheckout(
      ctx({ target: { planKey: 'pro', interval: 'lifetime', currency: 'USD' } }),
    );
    expect(life).toEqual({ ok: true, purpose: 'initial', periodEnd: null });
  });

  it('early renewal extends from the current end; grace renews from now; past due recovers', () => {
    const end = new Date('2027-02-10T00:00:00.000Z');
    expect(decideCheckout(ctx({ current: sub('active', end) }))).toEqual({
      ok: true,
      purpose: 'renewal',
      periodEnd: addInterval(end, 'month'),
    });
    expect(
      decideCheckout(ctx({ current: sub('grace', new Date('2027-01-20T00:00:00Z')) })),
    ).toEqual({
      ok: true,
      purpose: 'renewal',
      periodEnd: addInterval(NOW, 'month'),
    });
    expect(decideCheckout(ctx({ current: sub('past_due') }))).toEqual({
      ok: true,
      purpose: 'recovery',
      periodEnd: addInterval(NOW, 'month'),
    });
  });

  it('refuses what the lifecycle would refuse after payment', () => {
    const reason = (over: Partial<CheckoutContext>) => {
      const d = decideCheckout(ctx(over));
      return d.ok ? null : d.reason;
    };
    expect(reason({ providerSubscription: true })).toBe('provider_subscription');
    expect(reason({ current: sub('canceled') })).toBe('canceled');
    expect(reason({ current: sub('suspended') })).toBe('suspended');
    expect(reason({ current: sub('active', null) })).toBe('open_ended');
    expect(reason({ current: { ...sub('active'), planKey: 'team' } })).toBe('plan_change');
    expect(
      reason({
        current: sub('active'),
        target: { planKey: 'pro', interval: 'lifetime', currency: 'IRR' },
      }),
    ).toBe('plan_change');
    expect(reason({ current: sub('grace'), lastPaidCurrency: 'USD' })).toBe('currency_mismatch');
    // A first purchase may pick either currency.
    expect(reason({ current: null, lastPaidCurrency: 'USD' })).toBeNull();
  });
});
