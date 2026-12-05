import { describe, expect, it } from 'vitest';
import { FakePaymentAdapter } from './adapters/fake.js';
import { NonePaymentAdapter } from './adapters/none.js';
import {
  defineCapabilities,
  NO_CAPABILITIES,
  requireCapability,
  supports,
  type PaymentCapabilityProfile,
} from './capabilities.js';
import {
  createPaymentRegistry,
  paymentsEnvSchema,
  PaymentsConfigError,
  resolvePaymentsConfig,
} from './config.js';
import { paymentAdapterConformance } from './conformance.js';
import { isPaymentError, PaymentError } from './errors.js';
import { createPaymentGateway, type PaymentCallEvent } from './gateway.js';
import { lifecycleEventFor, PAYMENT_LIFECYCLE_EVENTS, paymentEventKey } from './lifecycle.js';
import { addMoney, money, subtractMoney } from './money.js';
import { redactPaymentPayload, REDACTED } from './redact.js';
import type { PaymentGateway, PaymentWebhookKind } from './types.js';

/**
 * An illustrative capability profile of a typical Iranian redirect gateway (ADR-0077 §3): hosted
 * page + server-side verify, one-time only, IRR only, no webhooks, no recurring, full refunds at
 * most. Docs/tests only — no real gateway code exists (P9-05, #81).
 */
const IRAN_REDIRECT_GATEWAY_PROFILE: PaymentCapabilityProfile = defineCapabilities({
  features: ['one_time', 'redirect_verify', 'refund_full'],
  currencies: ['IRR'],
  regions: ['IR'],
});

const IRR = (n: number) => money(n, 'IRR');
const RETURN = 'https://app.example.invalid/billing/return';

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'resolved';
  } catch (error) {
    return isPaymentError(error) ? error.code : `other:${String(error)}`;
  }
}

function fakeHarness(capabilities?: PaymentCapabilityProfile) {
  return {
    create() {
      const fake = new FakePaymentAdapter(capabilities ? { capabilities } : {});
      return {
        gateway: createPaymentGateway(fake),
        driver: {
          scriptOutcome: (ref: string, o: 'succeed' | 'decline' | 'pending' | 'cancel') =>
            void fake.script(ref, o),
          settle: (ref: string, o: 'succeed' | 'decline' | 'cancel') => fake.settle(ref, o),
          webhook: (
            ref: string,
            kind: Parameters<FakePaymentAdapter['webhook']>[1],
            opts?: { tamper?: boolean },
          ) => fake.webhook(ref, kind, opts),
        },
      };
    },
  };
}

describe('money (integer minor units)', () => {
  it('accepts safe integers in known currencies only', () => {
    expect(money(1_990_000, 'IRR')).toEqual({ amountMinor: 1_990_000, currency: 'IRR' });
    expect(() => money(4.99, 'USD')).toThrow(PaymentError);
    expect(() => money(-1, 'USD')).toThrow(PaymentError);
    expect(money(0, 'USD').amountMinor).toBe(0);
    expect(() => money(Number.MAX_SAFE_INTEGER + 1, 'IRR')).toThrow(PaymentError);
    expect(() => money(100, 'EUR')).toThrow(PaymentError);
  });

  it('adds and subtracts within one currency only', () => {
    expect(addMoney(IRR(10), IRR(5)).amountMinor).toBe(15);
    expect(subtractMoney(IRR(10), IRR(4)).amountMinor).toBe(6);
    expect(() => addMoney(IRR(1), money(1, 'USD'))).toThrow(PaymentError);
    expect(() => subtractMoney(IRR(1), IRR(2))).toThrow(PaymentError);
  });
});

describe('capability model', () => {
  it('answers feature and currency questions from the declared profile', () => {
    expect(supports(IRAN_REDIRECT_GATEWAY_PROFILE, 'one_time')).toBe(true);
    expect(supports(IRAN_REDIRECT_GATEWAY_PROFILE, 'recurring')).toBe(false);
    expect(supports(IRAN_REDIRECT_GATEWAY_PROFILE, 'webhooks')).toBe(false);
    expect(supports(IRAN_REDIRECT_GATEWAY_PROFILE, { currency: 'IRR' })).toBe(true);
    expect(supports(IRAN_REDIRECT_GATEWAY_PROFILE, { currency: 'USD' })).toBe(false);
    expect(supports(NO_CAPABILITIES, 'one_time')).toBe(false);
  });

  it('partial refunds imply full refunds', () => {
    const p = defineCapabilities({
      features: ['one_time', 'redirect_verify', 'refund_partial'],
      currencies: ['USD'],
      regions: [],
    });
    expect(supports(p, 'refund_full')).toBe(true);
  });

  it('the guard throws CAPABILITY_NOT_SUPPORTED naming only the capability', () => {
    try {
      requireCapability(IRAN_REDIRECT_GATEWAY_PROFILE, 'recurring', 'ir');
      expect.unreachable();
    } catch (error) {
      expect(isPaymentError(error, 'CAPABILITY_NOT_SUPPORTED')).toBe(true);
      expect((error as PaymentError).toJSON()).toMatchObject({
        provider: 'ir',
        details: { capability: 'recurring' },
      });
    }
    expect(() => requireCapability(IRAN_REDIRECT_GATEWAY_PROFILE, { currency: 'USD' })).toThrow(
      /does not support/,
    );
  });

  it('rejects unknown flags and profiles that could never confirm a payment', () => {
    expect(() =>
      defineCapabilities({ features: ['teleport' as never], currencies: [], regions: [] }),
    ).toThrow(/Unknown payment capability/);
    expect(() =>
      defineCapabilities({ features: ['one_time'], currencies: ['IRR'], regions: [] }),
    ).toThrow(/redirect_verify, webhooks/);
  });
});

describe('config and registry', () => {
  const parse = (raw: Record<string, string>) => paymentsEnvSchema.parse(raw);
  // P9-07: `fake` needs its webhook secret (≥ 32 chars).
  const SECRET = { PAYMENTS_FAKE_WEBHOOK_SECRET: 'fake-webhook-secret-for-unit-tests-0123456789' };

  it('defaults to none everywhere, including development', () => {
    for (const NODE_ENV of ['development', 'test', 'production']) {
      const config = resolvePaymentsConfig({ ...parse({}), NODE_ENV });
      expect(config.provider).toBe('none');
      expect(config.routes).toEqual({ IRR: 'none', USD: 'none' });
    }
  });

  it('accepts fake only in development and test', () => {
    expect(
      resolvePaymentsConfig({
        ...parse({ PAYMENTS_PROVIDER: 'fake', ...SECRET }),
        NODE_ENV: 'test',
      }),
    ).toMatchObject({ provider: 'fake' });
    expect(() =>
      resolvePaymentsConfig({ ...parse({ PAYMENTS_PROVIDER: 'fake' }), NODE_ENV: 'production' }),
    ).toThrow(PaymentsConfigError);
    expect(() =>
      resolvePaymentsConfig({ ...parse({ PAYMENTS_PROVIDER_USD: 'fake' }), NODE_ENV: 'staging' }),
    ).toThrow(/only allowed with NODE_ENV=development or test/);
  });

  it('rejects unknown provider ids and treats blank as unset', () => {
    expect(() => parse({ PAYMENTS_PROVIDER: 'paypal' })).toThrow();
    expect(parse({ PAYMENTS_PROVIDER: ' ' }).PAYMENTS_PROVIDER).toBeUndefined();
  });

  it('routes per currency and shares one adapter instance per provider', () => {
    const config = resolvePaymentsConfig({
      ...parse({ PAYMENTS_PROVIDER: 'none', PAYMENTS_PROVIDER_IRR: 'fake', ...SECRET }),
      NODE_ENV: 'development',
    });
    const registry = createPaymentRegistry(config);
    expect(registry.forCurrency('IRR').id).toBe('fake');
    expect(registry.forCurrency('USD').id).toBe('none');
    expect(registry.default.id).toBe('none');
    expect(registry.byProvider('fake')).toBe(registry.forCurrency('IRR'));
    expect(registry.byProvider('vendor-x')).toBeUndefined();
  });

  it('none answers every call with PAYMENT_PROVIDER_UNAVAILABLE and supports nothing', async () => {
    const gateway = createPaymentGateway(new NonePaymentAdapter());
    expect(gateway.enabled).toBe(false);
    expect(gateway.supports('one_time')).toBe(false);
    const input = {
      idempotencyKey: 'key-00000001',
      amount: IRR(1000),
      purpose: 'initial' as const,
      reference: 'r',
      returnUrl: RETURN,
    };
    expect(await codeOf(gateway.createCheckout(input))).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
    expect(await codeOf(gateway.getPaymentStatus({ providerRef: 'x' }))).toBe(
      'PAYMENT_PROVIDER_UNAVAILABLE',
    );
    expect(await codeOf(gateway.parseWebhook({ rawBody: '', headers: {} }))).toBe(
      'PAYMENT_PROVIDER_UNAVAILABLE',
    );
    expect(await codeOf(new NonePaymentAdapter().refund())).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
  });
});

describe('fake adapter scenarios', () => {
  const setup = () => {
    const fake = new FakePaymentAdapter({ now: () => new Date('2026-12-05T00:00:00Z') });
    return { fake, gateway: createPaymentGateway(fake) };
  };
  const start = (gateway: PaymentGateway, reference: string, amount = IRR(1_990_000)) =>
    gateway.createCheckout({
      idempotencyKey: `co-${reference}-0001`,
      amount,
      purpose: 'initial',
      reference,
      returnUrl: RETURN,
    });

  it('is deterministic: sequential refs and a fake redirect host', async () => {
    const { gateway } = setup();
    const a = await start(gateway, 'a');
    const b = await start(gateway, 'b');
    expect(a.providerRef).toBe('fake_pay_000001');
    expect(b.providerRef).toBe('fake_pay_000002');
    expect(a.redirectUrl).toBe('https://payments.fake.invalid/checkout/fake_pay_000001');
  });

  it('scripts success, decline, pending and cancel', async () => {
    const { fake, gateway } = setup();
    const out: Record<string, string> = {};
    for (const o of ['succeed', 'decline', 'pending', 'cancel'] as const) {
      fake.script(`r-${o}`, o);
      const s = await start(gateway, `r-${o}`);
      const v = await gateway.verifyReturn({
        idempotencyKey: `vf-${o}-00001`,
        providerRef: s.providerRef,
        expectedAmount: s.amount,
      });
      out[o] = `${v.status}/${v.failureCode ?? '-'}`;
    }
    expect(out).toEqual({
      succeed: 'succeeded/-',
      decline: 'declined/card_declined',
      pending: 'pending/-',
      cancel: 'canceled/canceled_by_payer',
    });
  });

  it('emits signed webhooks and rejects tampered ones before parsing', async () => {
    const { fake, gateway } = setup();
    const s = await start(gateway, 'hook');
    const event = await gateway.parseWebhook(fake.webhook(s.providerRef, 'payment.succeeded'));
    expect(event).toMatchObject({
      provider: 'fake',
      providerRef: s.providerRef,
      eventId: 'fake_evt_000001',
      kind: 'payment.succeeded',
      purpose: 'initial',
      occurredAt: '2026-12-05T00:00:00.000Z',
    });
    expect(
      await codeOf(
        gateway.parseWebhook(fake.webhook(s.providerRef, 'payment.succeeded', { tamper: true })),
      ),
    ).toBe('WEBHOOK_SIGNATURE_INVALID');
    const signed = fake.webhook(s.providerRef, 'payment.succeeded');
    expect(
      await codeOf(
        gateway.parseWebhook({ rawBody: `${signed.rawBody} `, headers: signed.headers }),
      ),
    ).toBe('WEBHOOK_SIGNATURE_INVALID');
  });

  it('logs one metadata-only line per call and maps unknown failures to PROVIDER_ERROR', async () => {
    const events: PaymentCallEvent[] = [];
    const fake = new FakePaymentAdapter();
    const gateway = createPaymentGateway(fake, { log: (e) => events.push(e), now: () => 0 });
    await start(gateway, 'log');
    expect(events).toEqual([
      {
        provider: 'fake',
        operation: 'createCheckout',
        outcome: 'ok',
        status: 'pending',
        currency: 'IRR',
        durationMs: 0,
      },
    ]);
    const broken = createPaymentGateway(
      Object.assign(Object.create(fake) as FakePaymentAdapter, {
        getPaymentStatus: () => Promise.reject(new Error('socket hang up 4111111111111111')),
      }),
      { log: (e) => events.push(e) },
    );
    const err = await broken.getPaymentStatus({ providerRef: 'x' }).catch((e: unknown) => e);
    expect(isPaymentError(err, 'PAYMENT_PROVIDER_ERROR')).toBe(true);
    expect(JSON.stringify(err)).not.toContain('4111');
    expect(JSON.stringify(events)).not.toContain('4111');
  });

  it('an Iran-like profile refuses recurring, webhooks, USD and partial refunds', async () => {
    const gateway = createPaymentGateway(
      new FakePaymentAdapter({ capabilities: IRAN_REDIRECT_GATEWAY_PROFILE }),
    );
    expect(gateway.supports('recurring')).toBe(false);
    expect(await codeOf(start(gateway, 'usd', money(499, 'USD')))).toBe('CAPABILITY_NOT_SUPPORTED');
    expect(
      await codeOf(
        gateway.createSubscription({
          idempotencyKey: 'sub-000000001',
          amount: IRR(1000),
          interval: 'month',
          reference: 'r',
          returnUrl: RETURN,
        }),
      ),
    ).toBe('CAPABILITY_NOT_SUPPORTED');
    expect(await codeOf(gateway.parseWebhook({ rawBody: '{}', headers: {} }))).toBe(
      'CAPABILITY_NOT_SUPPORTED',
    );
  });
});

describe('conformance kit', () => {
  describe('fake (full profile)', () => {
    for (const c of paymentAdapterConformance(fakeHarness())) it(c.name, c.run);
  });
  describe('fake (Iran-like redirect profile)', () => {
    for (const c of paymentAdapterConformance(fakeHarness(IRAN_REDIRECT_GATEWAY_PROFILE))) {
      it(c.name, c.run);
    }
  });
  describe('fake (USD)', () => {
    for (const c of paymentAdapterConformance({ ...fakeHarness(), currency: 'USD' })) {
      it(c.name, c.run);
    }
  });
});

describe('lifecycle mapping (P9-03)', () => {
  it('maps verified payments by purpose', () => {
    expect(lifecycleEventFor({ source: 'payment', status: 'succeeded', purpose: 'initial' })).toBe(
      'activate',
    );
    expect(lifecycleEventFor({ source: 'payment', status: 'succeeded', purpose: 'renewal' })).toBe(
      'renew',
    );
    expect(lifecycleEventFor({ source: 'payment', status: 'succeeded', purpose: 'recovery' })).toBe(
      'recover',
    );
    expect(lifecycleEventFor({ source: 'payment', status: 'declined', purpose: 'renewal' })).toBe(
      'payment_failed',
    );
    expect(
      lifecycleEventFor({ source: 'payment', status: 'declined', purpose: 'initial' }),
    ).toBeNull();
    expect(
      lifecycleEventFor({ source: 'payment', status: 'pending', purpose: 'initial' }),
    ).toBeNull();
    expect(
      lifecycleEventFor({ source: 'payment', status: 'partially_refunded', purpose: 'initial' }),
    ).toBeNull();
    expect(lifecycleEventFor({ source: 'payment', status: 'refunded', purpose: 'initial' })).toBe(
      'refund',
    );
  });

  it('maps webhooks', () => {
    const w = (kind: PaymentWebhookKind) =>
      lifecycleEventFor({ source: 'webhook', kind, purpose: 'renewal' });
    expect(w('subscription.renewed')).toBe('renew');
    expect(w('subscription.renewal_failed')).toBe('payment_failed');
    expect(w('subscription.canceled')).toBe('cancel');
    expect(w('payment.refunded')).toBe('refund');
    expect(w('payment.pending')).toBeNull();
    expect(w('payment.canceled')).toBeNull();
  });

  it('builds stable, bounded event keys', () => {
    expect(paymentEventKey('fake', 'fake_evt_000001', 'payment.succeeded')).toBe(
      'pay:fake:fake_evt_000001:payment.succeeded',
    );
    expect(paymentEventKey('p', 'a/b c', 'k')).toBe('pay:p:a_b_c:k');
    expect(paymentEventKey('p'.repeat(100), 'r'.repeat(100), 'k'.repeat(100)).length).toBe(198);
    expect(PAYMENT_LIFECYCLE_EVENTS).toHaveLength(8);
  });
});

describe('redaction', () => {
  it('redacts sensitive keys and masks PAN-like digit runs', () => {
    const out = redactPaymentPayload({
      Authority: 'A0000000000000000000000000123',
      card_number: '6037-9911-2345-6789',
      CardPan: '603799******6789',
      cvv2: '123',
      mobile: '09120000000',
      status: 100,
      note: 'paid with 6037 9911 2345 6789 ok',
      nested: { email: 'x@y.z', amount: 1990000, ref_id: 1234567890123 },
    }) as Record<string, unknown>;
    expect(out.card_number).toBe(REDACTED);
    expect(out.CardPan).toBe(REDACTED);
    expect(out.cvv2).toBe(REDACTED);
    expect(out.mobile).toBe(REDACTED);
    expect(out.status).toBe(100);
    expect(out.note).toBe('paid with [pan:****6789] ok');
    expect(out.nested).toEqual({ email: REDACTED, amount: 1990000, ref_id: '[pan:****0123]' });
  });
});
