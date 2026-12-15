import type { AccountPlan, CatalogPlan, PlanAssignmentView } from '@habit/shared-types';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/errors';
import { formatMoney, minorToDecimal, tomanNumber } from './money';
import {
  RETURN_POLL_MAX,
  checkoutBlockedReason,
  defaultCurrency,
  offeredCurrencies,
  paidPlans,
  pricesIn,
  refusalReason,
  returnOutcome,
  safeProviderUrl,
  subscriptionActions,
} from './state';

// Backlog P9-08 part 2 (ADR-0100): money from integer minor units without floats (IRR shown as
// Toman), and the page's display rules — the API stays the authority for every decision.

const toman = (amount: string) => `${amount} Toman`;

describe('money', () => {
  it('scales minor units exactly', () => {
    expect(minorToDecimal(499, 2)).toBe('4.99');
    expect(minorToDecimal(5, 2)).toBe('0.05');
    expect(minorToDecimal(-1999, 2)).toBe('-19.99');
    expect(minorToDecimal(3_000_000, 0)).toBe('3000000');
    expect(() => minorToDecimal(1.5, 2)).toThrow(RangeError);
  });

  it('shows IRR rials as exact Toman with locale digits', () => {
    expect(tomanNumber(3_000_000, 'en')).toBe('300,000');
    expect(tomanNumber(3_000_000, 'fa')).toBe('۳۰۰٬۰۰۰');
    expect(tomanNumber(15, 'en')).toBe('1.5');
    // Beyond 2^53 / 10 the decimal string keeps every digit.
    expect(tomanNumber(9_007_199_254_740_990, 'en')).toBe('900,719,925,474,099');
    expect(formatMoney(300_000_000, 'IRR', 'en', toman)).toBe('30,000,000 Toman');
  });

  it('formats USD cents per locale', () => {
    expect(formatMoney(499, 'USD', 'en', toman)).toBe('$4.99');
    expect(formatMoney(3999, 'USD', 'fa', toman)).toMatch(/۳۹٫۹۹/);
  });
});

const assignment = (over: Partial<PlanAssignmentView>): PlanAssignmentView => ({
  status: 'active',
  source: 'future_provider',
  startsAt: '2026-12-01T00:00:00.000Z',
  endsAt: '2027-01-01T00:00:00.000Z',
  renewal: 'manual',
  graceEndsAt: null,
  ...over,
});
const account = (a: PlanAssignmentView | null): AccountPlan => ({
  plan: a ? { key: 'pro', names: { en: 'Pro', fa: 'حرفه‌ای' }, version: 1 } : null,
  assignment: a,
  entitlements: [],
  usage: { activeHabits: 0, activeGoals: 0 },
});
const NOW = new Date('2026-12-15T00:00:00.000Z');

describe('subscription actions and hints', () => {
  it('free: nothing to cancel, plans offered', () => {
    expect(subscriptionActions(account(null), NOW)).toEqual({
      cancel: false,
      resume: false,
      portal: false,
    });
    expect(checkoutBlockedReason(account(null))).toBeNull();
  });

  it('active manual: cancel; canceled in force: resume, buying hinted away', () => {
    expect(subscriptionActions(account(assignment({})), NOW).cancel).toBe(true);
    const canceled = account(assignment({ status: 'canceled' }));
    expect(subscriptionActions(canceled, NOW)).toEqual({
      cancel: false,
      resume: true,
      portal: false,
    });
    expect(checkoutBlockedReason(canceled)).toBe('canceled');
    const over = account(assignment({ status: 'canceled', endsAt: '2026-12-01T00:00:00.000Z' }));
    expect(subscriptionActions(over, NOW).resume).toBe(false);
  });

  it('auto renewal: portal and cancel, resume only in the portal, no checkout', () => {
    const auto = account(assignment({ renewal: 'auto' }));
    expect(subscriptionActions(auto, NOW)).toEqual({ cancel: true, resume: false, portal: true });
    expect(checkoutBlockedReason(auto)).toBe('provider_subscription');
    const canceled = account(assignment({ renewal: 'auto', status: 'canceled' }));
    expect(subscriptionActions(canceled, NOW).resume).toBe(false);
  });

  it('past due and grace may pay; open-ended and suspended may not', () => {
    expect(checkoutBlockedReason(account(assignment({ status: 'past_due' })))).toBeNull();
    expect(checkoutBlockedReason(account(assignment({ status: 'grace' })))).toBeNull();
    expect(subscriptionActions(account(assignment({ status: 'grace' })), NOW).cancel).toBe(false);
    expect(checkoutBlockedReason(account(assignment({ endsAt: null, source: 'admin' })))).toBe(
      'open_ended',
    );
    expect(checkoutBlockedReason(account(assignment({ status: 'suspended' })))).toBe('suspended');
  });
});

const plans: CatalogPlan[] = [
  { key: 'free', names: { en: 'Free', fa: 'رایگان' }, version: 1, entitlements: [], prices: [] },
  {
    key: 'pro',
    names: { en: 'Pro', fa: 'حرفه‌ای' },
    version: 1,
    entitlements: [],
    prices: [
      { currency: 'USD', amountMinor: 3999, interval: 'year' },
      { currency: 'IRR', amountMinor: 3_000_000, interval: 'month' },
      { currency: 'USD', amountMinor: 499, interval: 'month' },
    ],
  },
];

describe('catalog', () => {
  it('never sells the free plan and never mixes currencies', () => {
    expect(paidPlans(plans).map((p) => p.key)).toEqual(['pro']);
    expect(offeredCurrencies(plans)).toEqual(['USD', 'IRR']);
    expect(pricesIn(plans[1]!, 'USD').map((p) => p.interval)).toEqual(['month', 'year']);
    expect(pricesIn(plans[1]!, 'IRR').every((p) => p.currency === 'IRR')).toBe(true);
  });

  it('default currency: last paid, else by locale, else first', () => {
    const paid = {
      payments: [{ status: 'succeeded', currency: 'USD' }],
    } as unknown as Parameters<typeof defaultCurrency>[2];
    expect(defaultCurrency(['USD', 'IRR'], 'fa', paid)).toBe('USD');
    expect(defaultCurrency(['USD', 'IRR'], 'fa', undefined)).toBe('IRR');
    expect(defaultCurrency(['USD', 'IRR'], 'en', undefined)).toBe('USD');
    expect(defaultCurrency(['IRR'], 'en', undefined)).toBe('IRR');
    expect(defaultCurrency([], 'en', undefined)).toBeNull();
  });
});

describe('return outcome, refusals, provider URL', () => {
  it('only the server status decides; pending stops asking after the limit', () => {
    expect(returnOutcome({ status: 'succeeded' }, 1)).toBe('succeeded');
    expect(returnOutcome({ status: 'declined' }, 1)).toBe('failed');
    expect(returnOutcome({ status: 'canceled' }, 1)).toBe('failed');
    expect(returnOutcome({ status: 'refunded' }, 1)).toBe('refunded');
    expect(returnOutcome({ status: 'pending' }, 1)).toBe('checking');
    expect(returnOutcome({ status: 'pending' }, RETURN_POLL_MAX)).toBe('still_pending');
    expect(returnOutcome(undefined, 0)).toBe('checking');
  });

  it('reads a known refusal reason only', () => {
    const refused = new ApiError('CHECKOUT_NOT_ALLOWED', 'x', {
      status: 409,
      details: { reason: 'plan_change' },
    });
    expect(refusalReason(refused)).toBe('plan_change');
    expect(
      refusalReason(new ApiError('CHECKOUT_NOT_ALLOWED', 'x', { details: { reason: 'evil' } })),
    ).toBeNull();
    expect(refusalReason(new ApiError('CONFLICT', 'x'))).toBeNull();
    expect(refusalReason(new Error('x'))).toBeNull();
  });

  it('follows only https provider pages', () => {
    expect(safeProviderUrl('https://sandbox.zarinpal.com/pg/StartPay/A1')).toBe(
      'https://sandbox.zarinpal.com/pg/StartPay/A1',
    );
    expect(safeProviderUrl('javascript:alert(1)')).toBeNull();
    expect(safeProviderUrl('http://example.test/')).toBeNull();
    expect(safeProviderUrl('not a url')).toBeNull();
  });
});
