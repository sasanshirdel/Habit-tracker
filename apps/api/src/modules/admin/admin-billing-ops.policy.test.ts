import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  draftPriceRows,
  draftRefusal,
  draftSpec,
  entitlementSummary,
  priceSummary,
  type BaseVersion,
} from './admin-billing-ops.policy.js';
import {
  adminCouponCreateBodySchema,
  adminPlanDraftBodySchema,
  adminProblemPaymentsQuerySchema,
  adminWebhookEventsQuerySchema,
} from './admin-billing-ops.schemas.js';
import { redactAuditPayload } from './admin-audit.js';

const base: BaseVersion = {
  entitlements: [
    { key: 'habits.active.max', kind: 'limit', boolValue: null, limitValue: 10n },
    { key: 'ai.coach', kind: 'boolean', boolValue: true, limitValue: null },
    { key: 'goals.active.max', kind: 'limit', boolValue: null, limitValue: null },
    { key: 'retired.flag', kind: 'boolean', boolValue: true, limitValue: null },
  ],
  prices: [
    { currency: 'USD', interval: 'month', amountMinor: 499n, active: false, placeholder: true },
  ],
};

const input = (over: Record<string, unknown> = {}) =>
  adminPlanDraftBodySchema.parse({ reason: 'New prices', requestKey: randomUUID(), ...over });

describe('plan draft rules (P10-08 part 2, ADR-0095)', () => {
  it('copies the base version, overrides single entitlements, drops unknown keys', () => {
    const spec = draftSpec(base, input({ entitlements: { 'habits.active.max': 20 } }));
    expect(spec.entitlements).toEqual({
      'habits.active.max': 20,
      'ai.coach': true,
      'goals.active.max': null,
    });
    expect(spec.prices).toEqual([
      { currency: 'USD', interval: 'month', amountMinor: 499, active: false, placeholder: true },
    ]);
  });

  it('a given price list replaces the copied one; entered prices are decided (not placeholders)', () => {
    const spec = draftSpec(
      base,
      input({
        prices: [{ currency: 'IRR', interval: 'year', amountMinor: 1_500_000, active: true }],
      }),
    );
    expect(spec.prices).toEqual([
      {
        currency: 'IRR',
        interval: 'year',
        amountMinor: 1_500_000,
        active: true,
        placeholder: false,
      },
    ]);
    expect(draftRefusal('pro', spec)).toBeNull();
  });

  it('starts empty without a base version', () => {
    expect(draftSpec(null, input())).toEqual({ entitlements: {}, prices: [] });
  });

  it('refuses priced free plans, duplicates, part-Toman IRR and prices on sale below the minimum', () => {
    const price = (over: Record<string, unknown>) =>
      draftSpec(
        null,
        input({
          prices: [{ currency: 'USD', interval: 'month', amountMinor: 499, active: true, ...over }],
        }),
      );
    expect(draftRefusal('free', price({}))).toBe('free_plan_priced');
    expect(
      draftRefusal(
        'pro',
        draftSpec(
          null,
          input({
            prices: [
              { currency: 'USD', interval: 'month', amountMinor: 499, active: true },
              { currency: 'USD', interval: 'month', amountMinor: 599, active: false },
            ],
          }),
        ),
      ),
    ).toBe('duplicate_price');
    expect(draftRefusal('pro', price({ currency: 'IRR', amountMinor: 100_005 }))).toBe(
      'price_not_whole_toman',
    );
    expect(draftRefusal('pro', price({ amountMinor: 49 }))).toBe('price_below_provider_minimum');
    expect(draftRefusal('pro', price({ currency: 'IRR', amountMinor: 9_990 }))).toBe(
      'price_below_provider_minimum',
    );
    // Not on sale: any whole amount may be prepared.
    expect(draftRefusal('pro', price({ amountMinor: 0, active: false }))).toBeNull();
  });

  it('refuses an entitlement value of the wrong kind', () => {
    expect(draftRefusal('pro', draftSpec(null, input({ entitlements: { 'ai.coach': 3 } })))).toBe(
      'invalid_entitlement_value',
    );
    expect(
      draftRefusal('pro', draftSpec(null, input({ entitlements: { 'habits.active.max': true } }))),
    ).toBe('invalid_entitlement_value');
    expect(
      draftRefusal('pro', draftSpec(null, input({ entitlements: { 'habits.active.max': null } }))),
    ).toBeNull();
  });

  it('a price on sale is never stored as a placeholder (database CHECK)', () => {
    expect(
      draftPriceRows([
        { currency: 'USD', interval: 'month', amountMinor: 499, active: true, placeholder: true },
        { currency: 'USD', interval: 'year', amountMinor: 0, active: false, placeholder: true },
      ]).map((p) => p.placeholder),
    ).toEqual([false, true]);
  });

  it('summaries are flat strings the audit redaction keeps', () => {
    const prices = priceSummary([
      { currency: 'USD', interval: 'year', amountMinor: 3999, active: false },
      { currency: 'IRR', interval: 'month', amountMinor: 1_500_000n, active: true },
    ]);
    expect(prices).toBe('IRR/month 1500000 on, USD/year 3999 off');
    expect(priceSummary([])).toBe('none');
    const ents = entitlementSummary({ 'habits.active.max': null, 'ai.coach': false });
    expect(ents).toBe('ai.coach=false, habits.active.max=unlimited');
    expect(redactAuditPayload({ prices, entitlementChanges: ents, plan: 'pro' })).toEqual({
      prices,
      entitlementChanges: ents,
      plan: 'pro',
    });
  });
});

describe('part 2 request schemas', () => {
  it('plan drafts: integer minor units, known entitlements and currencies only, no extra keys', () => {
    const key = randomUUID();
    const ok = { reason: 'Price change', requestKey: key };
    expect(adminPlanDraftBodySchema.safeParse(ok).success).toBe(true);
    for (const bad of [
      { ...ok, prices: [{ currency: 'USD', interval: 'month', amountMinor: 4.99, active: true }] },
      { ...ok, prices: [{ currency: 'EUR', interval: 'month', amountMinor: 499, active: true }] },
      { ...ok, prices: [{ currency: 'USD', interval: 'month', amountMinor: -1, active: true }] },
      { ...ok, entitlements: { 'unknown.key': true } },
      { ...ok, publishedAt: '2027-01-01' },
      { ...ok, reason: 'x' },
      { ...ok, requestKey: 'not-a-uuid' },
    ]) {
      expect(adminPlanDraftBodySchema.safeParse(bad).success).toBe(false);
    }
  });

  it('coupons: either percent or amounts checked later, IRR whole Toman, reason and key required', () => {
    const ok = {
      code: 'SPRING27',
      percentOff: 20,
      reason: 'Spring sale',
      requestKey: randomUUID(),
    };
    expect(adminCouponCreateBodySchema.safeParse(ok).success).toBe(true);
    for (const bad of [
      { ...ok, percentOff: 100 },
      { ...ok, amountOffIrr: 15 },
      { ...ok, amountOffUsd: 1.5 },
      { ...ok, reason: undefined },
      { ...ok, requestKey: undefined },
      { ...ok, claimedCount: 0 },
      { ...ok, active: false },
    ]) {
      expect(adminCouponCreateBodySchema.safeParse(bad).success).toBe(false);
    }
  });

  it('operations filters default to the problem states', () => {
    expect(adminWebhookEventsQuerySchema.parse({})).toEqual({ status: 'problems', limit: 50 });
    expect(adminProblemPaymentsQuerySchema.parse({})).toEqual({ state: 'failed', limit: 50 });
    expect(adminWebhookEventsQuerySchema.safeParse({ status: 'deleted' }).success).toBe(false);
    expect(adminProblemPaymentsQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
  });
});
