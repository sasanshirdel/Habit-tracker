import type { PaymentsConfig } from '@habit/payments';
import { describe, expect, it } from 'vitest';
import { gatewayViews, grantPeriodEnd, revokeRefusal } from './admin-billing.policy.js';
import {
  adminBillingUserLookupSchema,
  adminPlanGrantBodySchema,
  adminPlanRevokeBodySchema,
} from './admin-billing.schemas.js';

const config = (routes: PaymentsConfig['routes'], extra: Partial<PaymentsConfig> = {}) =>
  ({ provider: 'none', routes, anyEnabled: true, ...extra }) as PaymentsConfig;

const REQUEST_KEY = '0190f0e8-0000-7000-8000-000000000001';

describe('gatewayViews (P10-08, ADR-0092)', () => {
  it('shows Zarinpal and Stripe as not configured while everything is none', () => {
    const views = gatewayViews(config({ IRR: 'none', USD: 'none' }), new Map());
    expect(views).toEqual([
      {
        provider: 'zarinpal',
        configured: false,
        mode: null,
        currencies: [],
        enabled: true,
        open: false,
        updatedAt: null,
      },
      {
        provider: 'stripe',
        configured: false,
        mode: null,
        currencies: [],
        enabled: true,
        open: false,
        updatedAt: null,
      },
    ]);
  });

  it('marks routed providers configured, with their mode and never a credential', () => {
    const cfg = config(
      { IRR: 'zarinpal', USD: 'stripe' },
      {
        zarinpal: { mode: 'sandbox' } as PaymentsConfig['zarinpal'],
        stripe: { mode: 'test' } as PaymentsConfig['stripe'],
      },
    );
    Object.defineProperty(cfg.stripe, 'secretKey', { value: 'sk_test_x', enumerable: false });
    const views = gatewayViews(cfg, new Map());
    expect(views.map((v) => [v.provider, v.configured, v.mode, v.currencies, v.open])).toEqual([
      ['zarinpal', true, 'sandbox', ['IRR'], true],
      ['stripe', true, 'test', ['USD'], true],
    ]);
    expect(JSON.stringify(views)).not.toContain('sk_test');
  });

  it('a switch only narrows: off closes a configured gateway, on never opens an unconfigured one', () => {
    const at = new Date('2027-01-15T10:00:00Z');
    const views = gatewayViews(
      config({ IRR: 'fake', USD: 'none' }),
      new Map([
        ['fake', { enabled: false, updatedAt: at }],
        ['stripe', { enabled: true, updatedAt: at }],
      ]),
    );
    const byId = Object.fromEntries(views.map((v) => [v.provider, v]));
    expect(byId.fake).toMatchObject({
      configured: true,
      enabled: false,
      open: false,
      mode: 'test',
    });
    expect(byId.fake?.updatedAt).toBe(at.toISOString());
    expect(byId.stripe).toMatchObject({ configured: false, enabled: true, open: false });
  });
});

describe('grantPeriodEnd', () => {
  it('adds whole UTC days to the server clock', () => {
    expect(grantPeriodEnd(new Date('2027-01-31T23:30:00Z'), 30).toISOString()).toBe(
      '2027-03-02T23:30:00.000Z',
    );
  });
  it('refuses a non-positive or fractional length', () => {
    expect(() => grantPeriodEnd(new Date(), 0)).toThrow(RangeError);
    expect(() => grantPeriodEnd(new Date(), 1.5)).toThrow(RangeError);
  });
});

describe('revokeRefusal', () => {
  it('allows only an admin-granted plan without a live provider subscription', () => {
    expect(revokeRefusal(null, false)).toBe('no_subscription');
    expect(revokeRefusal({ source: 'future_provider' }, false)).toBe('not_admin_granted');
    expect(revokeRefusal({ source: 'default' }, false)).toBe('not_admin_granted');
    expect(revokeRefusal({ source: 'admin' }, true)).toBe('provider_subscription_live');
    expect(revokeRefusal({ source: 'admin' }, false)).toBeNull();
  });
});

describe('admin billing request schemas', () => {
  it('grant: needs a reason, a bounded whole number of days and a request key', () => {
    const ok = { planKey: 'pro', days: 30, reason: 'Support goodwill', requestKey: REQUEST_KEY };
    expect(adminPlanGrantBodySchema.parse(ok)).toEqual(ok);
    for (const bad of [
      { ...ok, reason: '  ' },
      { ...ok, reason: 'x\u0007y z' },
      { ...ok, days: 0 },
      { ...ok, days: 367 },
      { ...ok, days: 1.5 },
      { ...ok, requestKey: 'nope' },
      { ...ok, planKey: 'Pro!' },
      { ...ok, amountMinor: 100 },
    ]) {
      expect(adminPlanGrantBodySchema.safeParse(bad).success).toBe(false);
    }
  });

  it('revoke: needs a reason and a request key', () => {
    expect(
      adminPlanRevokeBodySchema.safeParse({ reason: 'ok?', requestKey: REQUEST_KEY }).success,
    ).toBe(true);
    expect(adminPlanRevokeBodySchema.safeParse({ requestKey: REQUEST_KEY }).success).toBe(false);
  });

  it('lookup: exactly one of an id or an exact e-mail', () => {
    expect(adminBillingUserLookupSchema.safeParse({ email: 'a@example.test' }).success).toBe(true);
    expect(adminBillingUserLookupSchema.safeParse({ userId: REQUEST_KEY }).success).toBe(true);
    expect(adminBillingUserLookupSchema.safeParse({}).success).toBe(false);
    expect(
      adminBillingUserLookupSchema.safeParse({ email: 'a@example.test', userId: REQUEST_KEY })
        .success,
    ).toBe(false);
    expect(adminBillingUserLookupSchema.safeParse({ email: 'nobody' }).success).toBe(false);
  });
});
