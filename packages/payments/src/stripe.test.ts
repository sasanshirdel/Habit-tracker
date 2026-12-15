import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  formEncode,
  parseStripeEvent,
  STRIPE_API_VERSION,
  STRIPE_CAPABILITIES,
  STRIPE_SIGNATURE_HEADER,
  StripePaymentAdapter,
  type StripeAdapterOptions,
} from './adapters/stripe.js';
import { createStripeTestMock, parseStripeForm } from './adapters/stripe-test-mock.js';
import { FakePaymentAdapter } from './adapters/fake.js';
import { NonePaymentAdapter } from './adapters/none.js';
import { supports } from './capabilities.js';
import {
  createPaymentRegistry,
  paymentsEnvSchema,
  PaymentsConfigError,
  resolvePaymentsConfig,
} from './config.js';
import { paymentAdapterConformance } from './conformance.js';
import { isPaymentError } from './errors.js';
import { createPaymentGateway, type PaymentCallEvent } from './gateway.js';
import { lifecycleEventFor } from './lifecycle.js';
import { money } from './money.js';

// Stripe adapter (backlog P9-06, ADR-0080). Every test runs the real adapter against the
// in-memory Stripe mock passed as its `fetch`: no socket is opened, ever. Keys and secrets are
// assembled at run time so no Stripe-shaped secret literal sits in the repository.
const KEY = ['sk', 'test', 'UnitTestKeyNotARealSecretValue'].join('_');
const LIVE_KEY = ['sk', 'live', 'UnitTestKeyNotARealSecretValue'].join('_');
const WHSEC = ['whsec', 'UnitTestSigningSecretNotRealAbcdefgh'].join('_');
const WHSEC_OLD = ['whsec', 'UnitTestOldSigningSecretNotRealXyz'].join('_');
const PRICE_MONTH = 'price_UnitMonthlyPro';
const PRICE_YEAR = 'price_UnitYearlyPro';
const RETURN = 'https://api.example.invalid/api/v1/billing/callback/stripe';
const USD = (n: number) => money(n, 'USD');
const NOW = 1_800_000_000_000;

function setup(options: Partial<StripeAdapterOptions> = {}, now = () => NOW) {
  const mock = createStripeTestMock({
    secretKey: KEY,
    prices: {
      [PRICE_MONTH]: { amount: 499, interval: 'month' },
      [PRICE_YEAR]: { amount: 3999, interval: 'year' },
    },
    now,
  });
  const adapter = new StripePaymentAdapter({
    secretKey: KEY,
    mode: 'test',
    webhookSecrets: [WHSEC],
    prices: { month: PRICE_MONTH, year: PRICE_YEAR },
    fetch: mock.fetch,
    now,
    ...options,
  });
  const log: PaymentCallEvent[] = [];
  const gateway = createPaymentGateway(adapter, { log: (e) => log.push(e) });
  return { mock, adapter, gateway, log };
}

let keySeq = 0;
const key = (label: string) => `st-${label}-${String((keySeq += 1)).padStart(5, '0')}`;

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (isPaymentError(error)) return error;
    throw error;
  }
  throw new Error('expected a PaymentError');
}

const checkout = (
  gateway: ReturnType<typeof setup>['gateway'],
  reference = 'ref-a',
  amount = 499,
) =>
  gateway.createCheckout({
    idempotencyKey: key('chk'),
    amount: USD(amount),
    purpose: 'initial',
    reference,
    returnUrl: RETURN,
  });

const subscribe = (
  gateway: ReturnType<typeof setup>['gateway'],
  interval: 'month' | 'year' = 'month',
) =>
  gateway.createSubscription({
    idempotencyKey: key('sub'),
    amount: USD(interval === 'month' ? 499 : 3999),
    interval,
    reference: 'user-plan-ref',
    returnUrl: RETURN,
  });

describe('Stripe adapter — conformance kit against the in-memory Stripe mock', () => {
  const cases = paymentAdapterConformance({
    currency: 'USD',
    amountMinor: 499,
    create: () => {
      const { mock, gateway } = setup();
      return {
        gateway,
        driver: {
          scriptOutcome: (reference, outcome) => mock.script(reference, outcome),
          settle: (ref, outcome) => {
            if (outcome === 'succeed') mock.complete(ref);
            else if (outcome === 'decline') mock.decline(ref);
            else mock.expire(ref);
          },
          webhook: (ref, kind, opts) => {
            if (kind === 'payment.succeeded') mock.complete(ref);
            const event = mock.event('checkout.session.completed', ref);
            return mock.deliver(event, { secret: WHSEC, tamper: opts?.tamper ?? false });
          },
        },
      };
    },
  });
  for (const c of cases) it(c.name, c.run);
});

describe('Stripe adapter — requests', () => {
  it('declares USD one-time + recurring + webhooks + redirect verify + portal + refunds (P9-10)', () => {
    expect(supports(STRIPE_CAPABILITIES, { currency: 'USD' })).toBe(true);
    expect(supports(STRIPE_CAPABILITIES, { currency: 'IRR' })).toBe(false);
    for (const f of [
      'one_time',
      'recurring',
      'webhooks',
      'redirect_verify',
      'customer_portal',
      'refund_full',
      'refund_partial',
    ] as const) {
      expect(supports(STRIPE_CAPABILITIES, f)).toBe(true);
    }
  });

  it('creates a payment-mode Checkout Session: form-encoded, Bearer, pinned version, idempotency key', async () => {
    const { mock, gateway } = setup();
    const session = await checkout(gateway, 'user:1/plan pro');
    expect(session.providerRef).toMatch(/^cs_test_/);
    expect(session.redirectUrl).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    expect(session.status).toBe('pending');
    expect(session.expiresAt).not.toBeNull();
    const call = mock.calls.at(-1)!;
    expect(call.method).toBe('POST');
    expect(call.path).toBe('/v1/checkout/sessions');
    expect(call.headers['stripe-version']).toBe(STRIPE_API_VERSION);
    expect(call.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(call.headers['idempotency-key']).toMatch(/^habit-checkout:st-chk-/);
    expect(call.headers).not.toHaveProperty('authorization'); // the mock never records it
    expect(call.body).toMatchObject({
      mode: 'payment',
      client_reference_id: 'user_1_plan_pro',
      line_items: [{ quantity: '1', price_data: { currency: 'usd', unit_amount: '499' } }],
      metadata: { habit_purpose: 'initial' },
    });
    expect(call.body).not.toHaveProperty('payment_method_types');
    expect(String(call.body.success_url)).toBe(`${RETURN}?session_id={CHECKOUT_SESSION_ID}`);
    expect(call.body.cancel_url).toBe(RETURN);
    expect((call.body.metadata as Record<string, string>).habit_key).toMatch(/^st-chk-/);
    expect(
      (
        (call.body.payment_intent_data as Record<string, unknown>).metadata as Record<
          string,
          string
        >
      ).habit_key,
    ).toMatch(/^st-chk-/);
  });

  it('creates a subscription-mode session with the configured price after checking the Price', async () => {
    const { mock, gateway } = setup();
    const sub = await subscribe(gateway, 'year');
    expect(sub.status).toBe('pending');
    expect(sub.providerRef).toMatch(/^cs_test_/);
    expect(sub.redirectUrl).toMatch(/^https:\/\//);
    expect(mock.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /v1/prices/${PRICE_YEAR}`,
      'POST /v1/checkout/sessions',
    ]);
    const body = mock.calls[1]!.body;
    expect(body).toMatchObject({
      mode: 'subscription',
      line_items: [{ price: PRICE_YEAR, quantity: '1' }],
    });
    expect(
      ((body.subscription_data as Record<string, unknown>).metadata as Record<string, string>)
        .habit_key,
    ).toMatch(/^st-sub-/);
  });

  it('refuses a subscription whose Stripe Price differs from our catalogue, or is not configured', async () => {
    const { gateway, mock } = setup();
    const wrong = await errorOf(
      gateway.createSubscription({
        idempotencyKey: key('sub'),
        amount: USD(599),
        interval: 'month',
        reference: 'r',
        returnUrl: RETURN,
      }),
    );
    expect(wrong.code).toBe('PAYMENT_INVALID_REQUEST');
    expect(wrong.details).toMatchObject({ reason: 'price_mismatch' });
    expect(mock.calls.some((c) => c.path === '/v1/checkout/sessions')).toBe(false);
    const { gateway: noYear } = setup({ prices: { month: PRICE_MONTH } });
    const missing = await errorOf(subscribe(noYear, 'year'));
    expect(missing.details).toMatchObject({ reason: 'price_not_configured' });
  });

  it('refuses http return URLs in live mode and non-USD amounts', async () => {
    const { mock } = setup();
    const live = createPaymentGateway(
      new StripePaymentAdapter({
        secretKey: LIVE_KEY,
        mode: 'live',
        webhookSecrets: [WHSEC],
        fetch: mock.fetch,
      }),
    );
    const err = await errorOf(
      live.createCheckout({
        idempotencyKey: key('chk'),
        amount: USD(499),
        purpose: 'initial',
        reference: 'r',
        returnUrl: 'http://127.0.0.1:4000/cb',
      }),
    );
    expect(err.details).toMatchObject({ reason: 'https_required' });
    const { gateway } = setup();
    expect((await errorOf(checkout(gateway, 'r', 0))).code).toBe('PAYMENT_INVALID_REQUEST');
    const irr = await errorOf(
      gateway.createCheckout({
        idempotencyKey: key('chk'),
        amount: money(3_000_000, 'IRR'),
        purpose: 'initial',
        reference: 'r',
        returnUrl: RETURN,
      }),
    );
    expect(irr.code).toBe('CAPABILITY_NOT_SUPPORTED');
  });

  it('constructor refuses malformed keys, a key of the other mode and bad webhook secrets (naming settings only)', () => {
    const base = { secretKey: KEY, mode: 'test' as const, webhookSecrets: [WHSEC] };
    expect(() => new StripePaymentAdapter({ ...base, secretKey: 'nope' })).toThrow(
      /PAYMENTS_STRIPE_SECRET_KEY/,
    );
    expect(() => new StripePaymentAdapter({ ...base, secretKey: LIVE_KEY })).toThrow(
      /does not match/,
    );
    expect(() => new StripePaymentAdapter({ ...base, webhookSecrets: [] })).toThrow(
      /WEBHOOK_SECRET/,
    );
    expect(() => new StripePaymentAdapter({ ...base, prices: { month: 'plan_x' } })).toThrow(
      /PRICE/,
    );
    try {
      new StripePaymentAdapter({ ...base, secretKey: `${KEY}!` });
    } catch (error) {
      expect(String(error)).not.toContain(KEY);
    }
    const adapter = new StripePaymentAdapter(base);
    expect(JSON.stringify(adapter)).not.toContain(KEY);
    expect(JSON.stringify(adapter)).not.toContain(WHSEC);
  });
});

describe('Stripe adapter — status and subscriptions', () => {
  it('maps session states: complete+paid succeeded, open pending, decline declined with its code, expired canceled', async () => {
    const { mock, gateway } = setup();
    const ok = await checkout(gateway, 'ok');
    mock.complete(ok.providerRef);
    const paid = await gateway.getPaymentStatus({
      providerRef: ok.providerRef,
      expectedAmount: USD(499),
    });
    expect(paid).toMatchObject({ status: 'succeeded', failureCode: null });
    expect(paid.traceId).toMatch(/^pi_/);

    const pending = await checkout(gateway, 'pending');
    expect((await gateway.getPaymentStatus({ providerRef: pending.providerRef })).status).toBe(
      'pending',
    );

    const declined = await checkout(gateway, 'declined');
    mock.decline(declined.providerRef, 'insufficient_funds');
    expect(await gateway.getPaymentStatus({ providerRef: declined.providerRef })).toMatchObject({
      status: 'declined',
      failureCode: 'insufficient_funds',
    });

    const expired = await checkout(gateway, 'expired');
    mock.expire(expired.providerRef);
    expect(await gateway.getPaymentStatus({ providerRef: expired.providerRef })).toMatchObject({
      status: 'canceled',
      failureCode: 'expired',
    });
    const retrieve = mock.calls.find(
      (c) => c.method === 'GET' && c.path.startsWith('/v1/checkout/sessions/'),
    )!;
    expect(retrieve.query['expand[]']).toBe('payment_intent');
  });

  it('never trusts a different amount: verify with the wrong expected amount fails', async () => {
    const { mock, gateway } = setup();
    const s = await checkout(gateway);
    mock.complete(s.providerRef);
    const err = await errorOf(
      gateway.verifyReturn({
        idempotencyKey: key('v'),
        providerRef: s.providerRef,
        expectedAmount: USD(500),
      }),
    );
    expect(err.code).toBe('PAYMENT_INVALID_REQUEST');
    expect(err.details).toMatchObject({ reason: 'amount_mismatch' });
  });

  it('reads invoices: paid succeeded, failed attempt declined, void canceled', async () => {
    const { mock, gateway } = setup();
    const sub = await subscribe(gateway);
    mock.complete(sub.providerRef);
    const subId = mock.sessions.get(sub.providerRef)!.subscription as string;
    const renewal = mock.renew(subId);
    expect(
      (await gateway.getPaymentStatus({ providerRef: renewal, expectedAmount: USD(499) })).status,
    ).toBe('succeeded');
    const failed = mock.renew(subId, { fail: true });
    expect(await gateway.getPaymentStatus({ providerRef: failed })).toMatchObject({
      status: 'declined',
      failureCode: 'payment_failed',
    });
    (mock.invoices.get(failed) as Record<string, unknown>).status = 'void';
    expect((await gateway.getPaymentStatus({ providerRef: failed })).status).toBe('canceled');
    expect((await errorOf(gateway.getPaymentStatus({ providerRef: 'in_Missing' }))).code).toBe(
      'PAYMENT_NOT_FOUND',
    );
  });

  it('retrieves a subscription with its period end; cancels at period end; expires an unpaid session', async () => {
    const { mock, gateway } = setup();
    const sub = await subscribe(gateway);
    mock.complete(sub.providerRef);
    const subId = mock.sessions.get(sub.providerRef)!.subscription as string;
    const got = await gateway.getSubscription({ providerRef: subId });
    expect(got).toMatchObject({ providerRef: subId, status: 'active' });
    expect(new Date(got.currentPeriodEnd!).getTime()).toBe(NOW + 30 * 86_400_000);
    expect((await gateway.getSubscription({ providerRef: sub.providerRef })).providerRef).toBe(
      subId,
    );

    const canceled = await gateway.cancelSubscription({
      idempotencyKey: key('c'),
      providerRef: subId,
    });
    expect(canceled.status).toBe('canceled');
    const update = mock.calls.find(
      (c) => c.method === 'POST' && c.path === `/v1/subscriptions/${subId}`,
    )!;
    expect(update.body).toEqual({ cancel_at_period_end: 'true' });
    expect(mock.subscriptions.get(subId)!.status).toBe('active'); // still paid through the period

    const open = await subscribe(gateway);
    const expired = await gateway.cancelSubscription({
      idempotencyKey: key('c'),
      providerRef: open.providerRef,
    });
    expect(expired.status).toBe('canceled');
    expect(mock.sessions.get(open.providerRef)!.status).toBe('expired');
  });

  it('opens a customer portal session for a known customer only', async () => {
    const { mock, gateway } = setup();
    const sub = await subscribe(gateway);
    mock.complete(sub.providerRef);
    const customer = mock.sessions.get(sub.providerRef)!.customer as string;
    const portal = await gateway.createPortalSession({
      idempotencyKey: key('portal'),
      customerRef: customer,
      returnUrl: 'https://app.example.invalid/settings',
    });
    expect(portal.url).toMatch(/^https:\/\/billing\.stripe\.com\//);
    expect(
      (
        await errorOf(
          gateway.createPortalSession({
            idempotencyKey: key('portal'),
            customerRef: 'cus_Unknown',
            returnUrl: RETURN,
          }),
        )
      ).code,
    ).toBe('PAYMENT_NOT_FOUND');
  });
});

describe('Stripe adapter — error mapping (no message, no key, no payload)', () => {
  const table = [
    ['network', 'PAYMENT_PROVIDER_UNAVAILABLE', { reason: 'network' }, true],
    ['timeout', 'PAYMENT_PROVIDER_UNAVAILABLE', { reason: 'timeout' }, true],
    ['http_500', 'PAYMENT_PROVIDER_UNAVAILABLE', { reason: 'http_error' }, true],
    ['rate_limit', 'PAYMENT_PROVIDER_UNAVAILABLE', { reason: 'rate_limited' }, true],
    ['html', 'PAYMENT_PROVIDER_ERROR', { reason: 'malformed_response' }, true],
  ] as const;
  for (const [fault, code, details, retryable] of table) {
    it(`${fault} → ${code}`, async () => {
      const { mock, gateway } = setup();
      mock.fault(fault);
      const err = await errorOf(checkout(gateway));
      expect(err.code).toBe(code);
      expect(err.details).toMatchObject(details);
      if (fault !== 'html') expect(err.retryable).toBe(retryable);
    });
  }

  it('a rejected key is UNAVAILABLE (not retryable) and nothing secret leaks', async () => {
    const { mock } = setup();
    const gateway = createPaymentGateway(
      new StripePaymentAdapter({
        secretKey: ['sk', 'test', 'SomeOtherUnitTestKeyValue'].join('_'),
        mode: 'test',
        webhookSecrets: [WHSEC],
        fetch: mock.fetch,
      }),
    );
    const err = await errorOf(checkout(gateway));
    expect(err.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
    expect(err.retryable).toBe(false);
    expect(err.details).toMatchObject({
      reason: 'key_rejected',
      httpStatus: 401,
      stripeType: 'authentication_error',
    });
    const text = JSON.stringify(err);
    expect(text).not.toMatch(/sk_test|Invalid API Key|mock/);
  });

  it('maps 404, idempotency conflicts, validation errors and card errors by Stripe type/code only', async () => {
    const { mock, gateway } = setup();
    expect((await errorOf(gateway.getPaymentStatus({ providerRef: 'cs_test_Unknown' }))).code).toBe(
      'PAYMENT_NOT_FOUND',
    );
    mock.failNext('/v1/checkout/sessions', {
      status: 400,
      type: 'idempotency_error',
      code: 'idempotency_key_in_use',
    });
    expect((await errorOf(checkout(gateway))).code).toBe('IDEMPOTENCY_KEY_REUSED');
    mock.failNext('/v1/checkout/sessions', {
      status: 400,
      type: 'invalid_request_error',
      code: 'parameter_invalid_integer',
    });
    const invalid = await errorOf(checkout(gateway));
    expect(invalid.code).toBe('PAYMENT_INVALID_REQUEST');
    expect(invalid.details).toMatchObject({ stripeCode: 'parameter_invalid_integer' });
    expect(invalid.retryable).toBe(false);
    mock.failNext('/v1/checkout/sessions', {
      status: 402,
      type: 'card_error',
      code: 'card_declined',
      decline_code: 'fraudulent',
    });
    const card = await errorOf(checkout(gateway));
    expect(card.code).toBe('PAYMENT_PROVIDER_ERROR');
    expect(card.details).toMatchObject({ declineCode: 'fraudulent', reason: 'card_error' });
  });

  it('the gateway logs metadata only', async () => {
    const { gateway, log, mock } = setup();
    mock.fault('http_500');
    await errorOf(checkout(gateway));
    expect(log).toEqual([
      expect.objectContaining({
        provider: 'stripe',
        operation: 'createCheckout',
        outcome: 'error',
        errorCode: 'PAYMENT_PROVIDER_UNAVAILABLE',
        currency: 'USD',
      }),
    ]);
    expect(JSON.stringify(log)).not.toContain('cs_');
  });
});

describe('Stripe webhooks — signature (Stripe-Signature format)', () => {
  const body = JSON.stringify({ id: 'evt_Sig', object: 'event' });
  const t = Math.floor(NOW / 1000);
  const sig = (secret: string, ts = t, payload = body) =>
    createHmac('sha256', secret).update(`${ts}.${payload}`, 'utf8').digest('hex');
  const verify = (header: string | undefined, secrets = [WHSEC]) =>
    new StripePaymentAdapter({
      secretKey: KEY,
      mode: 'test',
      webhookSecrets: secrets,
      now: () => NOW,
    }).verifyWebhook({
      rawBody: body,
      headers: { [STRIPE_SIGNATURE_HEADER]: header },
    });

  it('accepts t=…,v1=… computed with the whole whsec_ secret as the HMAC key', () => {
    expect(verify(`t=${t},v1=${sig(WHSEC)}`)).toEqual({ ok: true, timestamp: t });
  });
  it('ignores v0 (Stripe test scheme) and accepts any matching v1 among several', () => {
    expect(verify(`t=${t},v1=${'0'.repeat(64)},v0=${sig('x')},v1=${sig(WHSEC)}`).ok).toBe(true);
    expect(verify(`t=${t},v0=${sig(WHSEC)}`)).toEqual({ ok: false, reason: 'no_signature' });
  });
  it("accepts Stripe's optional debug entries (secret=, destination=, payload=) in any order", () => {
    const header = `secret=whsec_****abcd,v1=${sig(WHSEC)},destination=we_Abc,t=${t},payload=a25aefc6`;
    expect(verify(header).ok).toBe(true);
  });
  it('rotation: old and new endpoint secrets both verify', () => {
    expect(verify(`t=${t},v1=${sig(WHSEC_OLD)}`, [WHSEC, WHSEC_OLD]).ok).toBe(true);
    expect(verify(`t=${t},v1=${sig(WHSEC_OLD)}`, [WHSEC])).toEqual({
      ok: false,
      reason: 'signature_mismatch',
    });
  });
  it('rejects a timestamp outside 300 s, a missing header and a changed body', () => {
    expect(verify(`t=${t - 301},v1=${sig(WHSEC, t - 301)}`)).toEqual({
      ok: false,
      reason: 'timestamp_out_of_tolerance',
    });
    expect(verify(`t=${t + 301},v1=${sig(WHSEC, t + 301)}`).ok).toBe(false);
    expect(verify(undefined)).toEqual({ ok: false, reason: 'missing_header' });
    expect(verify(`t=${t},v1=${sig(WHSEC, t, `${body} `)}`)).toEqual({
      ok: false,
      reason: 'signature_mismatch',
    });
  });
  it('parseWebhook refuses before reading the body', async () => {
    const { adapter } = setup();
    const err = await errorOf(adapter.parseWebhook({ rawBody: 'not json', headers: {} }));
    expect(err.code).toBe('WEBHOOK_SIGNATURE_INVALID');
    const signed = (raw: string) => ({
      rawBody: raw,
      headers: { [STRIPE_SIGNATURE_HEADER]: `t=${t},v1=${sig(WHSEC, t, raw)}` },
    });
    expect((await errorOf(adapter.parseWebhook(signed('not json')))).code).toBe(
      'WEBHOOK_INVALID_PAYLOAD',
    );
    expect((await errorOf(adapter.parseWebhook(signed('{"object":"list"}')))).code).toBe(
      'WEBHOOK_INVALID_PAYLOAD',
    );
  });
});

describe('Stripe webhooks — event mapping', () => {
  async function completed() {
    const env = setup();
    const sub = await subscribe(env.gateway);
    env.mock.complete(sub.providerRef);
    const session = env.mock.sessions.get(sub.providerRef)!;
    return {
      ...env,
      sessionId: sub.providerRef,
      subId: session.subscription as string,
      invoiceId: session.invoice as string,
    };
  }
  const parse = (env: ReturnType<typeof setup>, event: Record<string, unknown>) =>
    env.adapter.parseWebhook(env.mock.deliver(event, { secret: WHSEC }));

  it('checkout.session.completed → payment.succeeded with subscription, customer, our key and related ids', async () => {
    const env = await completed();
    const ev = await parse(env, env.mock.event('checkout.session.completed', env.sessionId));
    expect(ev).toMatchObject({
      provider: 'stripe',
      kind: 'payment.succeeded',
      purpose: 'initial',
      providerRef: env.sessionId,
      amount: { amountMinor: 499, currency: 'USD' },
      subscriptionRef: env.subId,
      paymentKey: expect.stringMatching(/^st-sub-/),
      relatedRefs: [env.invoiceId],
    });
    expect(ev.customerRef).toMatch(/^cus_/);
    expect(ev.eventId).toMatch(/^evt_/);
  });

  it('an unpaid completed session is pending; async failure is declined', async () => {
    const env = setup();
    const s = await checkout(env.gateway);
    const unpaid = env.mock.event('checkout.session.completed', s.providerRef);
    (unpaid.data as { object: Record<string, unknown> }).object.payment_status = 'unpaid';
    expect((await parse(env, unpaid)).kind).toBe('payment.pending');
    expect(
      (await parse(env, env.mock.event('checkout.session.async_payment_failed', s.providerRef)))
        .kind,
    ).toBe('payment.declined');
  });

  it('invoice.paid: subscription_create is the initial payment, subscription_cycle a renewal with its period end', async () => {
    const env = await completed();
    const first = await parse(env, env.mock.event('invoice.paid', env.invoiceId));
    expect(first).toMatchObject({
      kind: 'payment.succeeded',
      purpose: 'initial',
      providerRef: env.invoiceId,
      subscriptionRef: env.subId,
    });
    const renewal = env.mock.renew(env.subId);
    const ev = await parse(env, env.mock.event('invoice.paid', renewal));
    expect(ev).toMatchObject({
      kind: 'payment.succeeded',
      purpose: 'renewal',
      providerRef: renewal,
      paymentKey: first.paymentKey,
    });
    expect(new Date(ev.periodEnd!).getTime()).toBe(NOW + 60 * 86_400_000);
    expect(lifecycleEventFor({ source: 'webhook', kind: ev.kind, purpose: ev.purpose })).toBe(
      'renew',
    );
  });

  it('invoice.payment_failed: a renewal failure is a declined renewal; a first-invoice failure is ignored', async () => {
    const env = await completed();
    const failed = env.mock.renew(env.subId, { fail: true });
    const ev = await parse(env, env.mock.event('invoice.payment_failed', failed));
    expect(ev).toMatchObject({ kind: 'payment.declined', purpose: 'renewal' });
    expect(lifecycleEventFor({ source: 'webhook', kind: ev.kind, purpose: ev.purpose })).toBe(
      'payment_failed',
    );
    const first = await parse(env, env.mock.event('invoice.payment_failed', env.invoiceId));
    expect(first).toMatchObject({ kind: 'event.ignored', ignoredReason: 'subscription_create' });
  });

  it('customer.subscription.updated: cancel scheduled / undone; other updates ignored; deleted → ended', async () => {
    const env = await completed();
    env.mock.setCancelAtPeriodEnd(env.subId, true);
    const cancel = await parse(
      env,
      env.mock.event('customer.subscription.updated', env.subId, {
        previousAttributes: { cancel_at_period_end: false },
      }),
    );
    expect(cancel).toMatchObject({
      kind: 'subscription.canceled',
      providerRef: env.subId,
      subscriptionRef: env.subId,
    });
    env.mock.setCancelAtPeriodEnd(env.subId, false);
    const resume = await parse(
      env,
      env.mock.event('customer.subscription.updated', env.subId, {
        previousAttributes: { cancel_at_period_end: true },
      }),
    );
    expect(resume.kind).toBe('subscription.resumed');
    const other = await parse(
      env,
      env.mock.event('customer.subscription.updated', env.subId, {
        previousAttributes: { metadata: {} },
      }),
    );
    expect(other).toMatchObject({ kind: 'event.ignored', ignoredReason: 'no_cancel_change' });
    env.mock.endSubscription(env.subId);
    const ended = await parse(env, env.mock.event('customer.subscription.deleted', env.subId));
    expect(ended.kind).toBe('subscription.ended');
    expect(lifecycleEventFor({ source: 'webhook', kind: ended.kind, purpose: ended.purpose })).toBe(
      'expire',
    );
    expect(
      lifecycleEventFor({ source: 'webhook', kind: resume.kind, purpose: resume.purpose }),
    ).toBe('resume');
  });

  it('charge.refunded: a full refund names the payment intent and its invoice (one lookup); partial is ignored', async () => {
    const env = await completed();
    const ev = await parse(env, env.mock.refundEvent(env.sessionId));
    expect(ev).toMatchObject({
      kind: 'payment.refunded',
      amount: { amountMinor: 499, currency: 'USD' },
      relatedRefs: [env.invoiceId],
    });
    expect(ev.providerRef).toMatch(/^pi_/);
    const lookup = env.mock.calls.at(-1)!;
    expect(lookup.path).toBe('/v1/invoice_payments');
    expect(lookup.query).toMatchObject({
      'payment[type]': 'payment_intent',
      'payment[payment_intent]': ev.providerRef,
    });
    expect(await parse(env, env.mock.refundEvent(env.sessionId, { partial: true }))).toMatchObject({
      kind: 'event.ignored',
      ignoredReason: 'partial_refund',
    });
    env.mock.fault('network');
    const down = await errorOf(parse(env, env.mock.refundEvent(env.sessionId)));
    expect(down.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
  });

  it('ignores unknown types, other currencies, and events of the other mode', async () => {
    const env = await completed();
    const other = env.mock.event('customer.updated' as string, env.subId);
    expect(await parse(env, other)).toMatchObject({
      kind: 'event.ignored',
      ignoredReason: 'unhandled_type',
    });
    const eur = env.mock.event('checkout.session.completed', env.sessionId);
    (eur.data as { object: Record<string, unknown> }).object.currency = 'eur';
    expect(await parse(env, eur)).toMatchObject({
      kind: 'event.ignored',
      ignoredReason: 'unsupported_currency',
    });
    const live = env.mock.event('checkout.session.completed', env.sessionId, { livemode: true });
    expect(await parse(env, live)).toMatchObject({
      kind: 'event.ignored',
      ignoredReason: 'livemode_mismatch',
    });
  });

  it('parseStripeEvent rejects bodies that are not Stripe events', () => {
    expect(parseStripeEvent(null, 'test')).toBeNull();
    expect(
      parseStripeEvent(
        { object: 'event', id: 'nope', type: 'x', created: 1, data: { object: {} } },
        'test',
      ),
    ).toBeNull();
    expect(
      parseStripeEvent(
        { object: 'event', id: 'evt_A', type: 'x', created: -1, data: { object: {} } },
        'test',
      ),
    ).toBeNull();
  });
});

describe('Stripe refunds (P9-10, ADR-0101)', () => {
  async function paidCheckout() {
    const env = setup();
    env.mock.script('ref-refund', 'succeed');
    const s = await checkout(env.gateway, 'ref-refund');
    return { ...env, ref: s.providerRef };
  }

  it('refunds part of a one-time payment: POST /v1/refunds on its intent, key, reason enum, metadata', async () => {
    const env = await paidCheckout();
    const k = key('refund');
    const r = await env.gateway.refund({
      idempotencyKey: k,
      providerRef: env.ref,
      amount: USD(199),
      reason: 'requested_by_customer',
    });
    expect(r).toMatchObject({
      provider: 'stripe',
      providerRef: env.ref,
      status: 'succeeded',
      amount: { amountMinor: 199, currency: 'USD' },
      payment: {
        status: 'partially_refunded',
        amount: { amountMinor: 499, currency: 'USD' },
        refunded: { amountMinor: 199, currency: 'USD' },
      },
    });
    expect(r.refundRef).toMatch(/^re_/);
    expect(r.payment.traceId).toMatch(/^pi_/);
    const call = env.mock.calls.at(-1)!;
    expect(call.method).toBe('POST');
    expect(call.path).toBe('/v1/refunds');
    expect(call.headers['idempotency-key']).toBe(`habit-refund:${k}`);
    expect(call.body).toMatchObject({
      payment_intent: r.payment.traceId,
      amount: '199',
      reason: 'requested_by_customer',
      metadata: { habit_refund_key: k },
      expand: ['charge'],
    });
  });

  it('a replay with the same key returns the same refund; the rest is refunded without an amount', async () => {
    const env = await paidCheckout();
    const k = key('refund');
    const first = await env.gateway.refund({
      idempotencyKey: k,
      providerRef: env.ref,
      amount: USD(100),
    });
    const again = await env.gateway.refund({
      idempotencyKey: k,
      providerRef: env.ref,
      amount: USD(100),
    });
    expect(again.refundRef).toBe(first.refundRef);
    expect(env.mock.refunds.size).toBe(1);
    const reused = await errorOf(
      env.gateway.refund({ idempotencyKey: k, providerRef: env.ref, amount: USD(50) }),
    );
    expect(reused.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const rest = await env.gateway.refund({ idempotencyKey: key('refund'), providerRef: env.ref });
    expect(rest.amount.amountMinor).toBe(399);
    expect(rest.payment.status).toBe('refunded');
    expect(env.mock.calls.at(-1)!.body).not.toHaveProperty('amount');
  });

  it('never sends a free-text or unknown reason; over-refunds are REFUND_EXCEEDS_CAPTURED', async () => {
    const env = await paidCheckout();
    await env.gateway.refund({
      idempotencyKey: key('refund'),
      providerRef: env.ref,
      amount: USD(10),
      reason: 'other',
    });
    expect(env.mock.calls.at(-1)!.body).not.toHaveProperty('reason');
    const over = await errorOf(
      env.gateway.refund({ idempotencyKey: key('refund'), providerRef: env.ref, amount: USD(490) }),
    );
    expect(over.code).toBe('REFUND_EXCEEDS_CAPTURED');
    await env.gateway.refund({ idempotencyKey: key('refund'), providerRef: env.ref });
    const twice = await errorOf(
      env.gateway.refund({ idempotencyKey: key('refund'), providerRef: env.ref }),
    );
    expect(twice.code).toBe('REFUND_EXCEEDS_CAPTURED');
  });

  it('refunds a subscription payment through its invoice payment (session and invoice refs)', async () => {
    const env = setup();
    const sub = await subscribe(env.gateway);
    env.mock.complete(sub.providerRef);
    const invoiceId = env.mock.sessions.get(sub.providerRef)!.invoice as string;
    const bySession = await env.gateway.refund({
      idempotencyKey: key('refund'),
      providerRef: sub.providerRef,
      amount: USD(99),
    });
    expect(bySession.payment.status).toBe('partially_refunded');
    const lookup = env.mock.calls.find((c) => c.path === '/v1/invoice_payments')!;
    expect(lookup.query).toMatchObject({ invoice: invoiceId, status: 'paid' });
    const byInvoice = await env.gateway.refund({
      idempotencyKey: key('refund'),
      providerRef: invoiceId,
    });
    expect(byInvoice.payment.traceId).toBe(bySession.payment.traceId);
    expect(byInvoice.payment.status).toBe('refunded');
  });

  it('an unpaid or unknown reference is PAYMENT_NOT_FOUND; IRR is refused before any call', async () => {
    const env = setup();
    const open = await checkout(env.gateway, 'ref-open');
    expect(
      (
        await errorOf(
          env.gateway.refund({ idempotencyKey: key('refund'), providerRef: open.providerRef }),
        )
      ).code,
    ).toBe('PAYMENT_NOT_FOUND');
    expect(
      (await errorOf(env.gateway.refund({ idempotencyKey: key('refund'), providerRef: 'nope_x' })))
        .code,
    ).toBe('PAYMENT_NOT_FOUND');
    const calls = env.mock.calls.length;
    const irr = await errorOf(
      env.gateway.refund({
        idempotencyKey: key('refund'),
        providerRef: open.providerRef,
        amount: money(10_000, 'IRR'),
      }),
    );
    expect(irr.code).toBe('CAPABILITY_NOT_SUPPORTED');
    expect(env.mock.calls.length).toBe(calls);
  });

  it('maps a pending / requires_action refund to pending and a failed one to failed; outages are retryable', async () => {
    const env = await paidCheckout();
    env.mock.refundCreateStatus('requires_action');
    const r = await env.gateway.refund({
      idempotencyKey: key('refund'),
      providerRef: env.ref,
      amount: USD(5),
    });
    expect(r.status).toBe('pending');
    env.mock.refundCreateStatus('failed');
    const f = await env.gateway.refund({
      idempotencyKey: key('refund'),
      providerRef: env.ref,
      amount: USD(5),
    });
    expect(f.status).toBe('failed');
    env.mock.fault('timeout');
    const down = await errorOf(
      env.gateway.refund({ idempotencyKey: key('refund'), providerRef: env.ref, amount: USD(5) }),
    );
    expect(down.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
    expect(down.retryable).toBe(true);
    expect(JSON.stringify(down)).not.toContain(KEY);
  });

  it('retrieveRefund by id: GET /v1/refunds/:id, current status, our key; a 404 is not found (not exhaustive)', async () => {
    const env = await paidCheckout();
    const k = key('refund');
    env.mock.refundCreateStatus('pending');
    const r = await env.gateway.refund({
      idempotencyKey: k,
      providerRef: env.ref,
      amount: USD(120),
    });
    env.mock.setRefundStatus(r.refundRef, 'succeeded');
    const posts = env.mock.calls.filter((c) => c.method === 'POST').length;
    const found = await env.gateway.retrieveRefund({
      providerRef: env.ref,
      refundRef: r.refundRef,
      idempotencyKey: k,
    });
    expect(found).toEqual({
      found: true,
      provider: 'stripe',
      paymentRef: r.payment.traceId,
      refund: {
        refundRef: r.refundRef,
        status: 'succeeded',
        amount: { amountMinor: 120, currency: 'USD' },
        refundKey: k,
      },
    });
    expect(env.mock.calls.at(-1)).toMatchObject({
      method: 'GET',
      path: `/v1/refunds/${r.refundRef}`,
    });
    const missing = await env.gateway.retrieveRefund({
      providerRef: env.ref,
      refundRef: 're_DoesNotExistAtStripe',
      idempotencyKey: k,
    });
    expect(missing).toEqual({ found: false, provider: 'stripe', exhaustive: false, unkeyed: [] });
    // A lookup never sends anything that could create a refund.
    expect(env.mock.calls.filter((c) => c.method === 'POST').length).toBe(posts);
    const bad = await errorOf(
      env.gateway.retrieveRefund({ providerRef: env.ref, refundRef: 'ch_123', idempotencyKey: k }),
    );
    expect(bad.code).toBe('PAYMENT_INVALID_REQUEST');
  });

  it('retrieveRefund without an id: lists the intent’s refunds (every page) and matches our key', async () => {
    const env = await paidCheckout();
    // The create call reached Stripe but its answer was lost: we never learnt the refund id.
    const k = key('refund');
    env.mock.loseNextAnswer('/v1/refunds');
    const lost = await errorOf(
      env.gateway.refund({ idempotencyKey: k, providerRef: env.ref, amount: USD(100) }),
    );
    expect(lost.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
    const dashboard = env.mock.dashboardRefund(env.ref, 50);
    const found = await env.gateway.retrieveRefund({ providerRef: env.ref, idempotencyKey: k });
    expect(found).toMatchObject({
      found: true,
      refund: { status: 'succeeded', amount: { amountMinor: 100 }, refundKey: k },
    });
    const list = env.mock.calls.findLast((c) => c.path === '/v1/refunds' && c.method === 'GET')!;
    expect(list.query).toMatchObject({
      payment_intent: expect.stringMatching(/^pi_/),
      limit: '100',
    });
    // Another key: not found, every refund read; the Dashboard refund is reported as unkeyed.
    const none = await env.gateway.retrieveRefund({
      providerRef: env.ref,
      idempotencyKey: key('refund'),
    });
    expect(none).toEqual({
      found: false,
      provider: 'stripe',
      exhaustive: true,
      unkeyed: [
        {
          refundRef: dashboard,
          status: 'succeeded',
          amount: { amountMinor: 50, currency: 'USD' },
          refundKey: null,
        },
      ],
    });
  });

  it('retrieveRefund pages through many refunds; a cut-short list is not exhaustive; outages throw', async () => {
    const env = await paidCheckout();
    for (let i = 0; i < 3; i += 1) {
      await env.gateway.refund({
        idempotencyKey: key('refund'),
        providerRef: env.ref,
        amount: USD(1),
      });
    }
    const target = key('refund');
    await env.gateway.refund({ idempotencyKey: target, providerRef: env.ref, amount: USD(2) });
    for (let i = 0; i < 205; i += 1) env.mock.dashboardRefund(env.ref, 1);
    // Newest first: our refund sits behind 205 newer ones (pages 1–3).
    const found = await env.gateway.retrieveRefund({
      providerRef: env.ref,
      idempotencyKey: target,
    });
    expect(found.found).toBe(true);
    const pages = env.mock.calls.filter((c) => c.path === '/v1/refunds' && c.method === 'GET');
    expect(pages).toHaveLength(3);
    expect(pages[1]!.query.starting_after).toMatch(/^re_/);
    for (let i = 0; i < 300; i += 1) env.mock.dashboardRefund(env.ref, 1);
    const cut = await env.gateway.retrieveRefund({
      providerRef: env.ref,
      idempotencyKey: key('refund'),
    });
    expect(cut).toMatchObject({ found: false, exhaustive: false });
    env.mock.fault('http_500');
    const down = await errorOf(
      env.gateway.retrieveRefund({ providerRef: env.ref, idempotencyKey: target }),
    );
    expect(down.code).toBe('PAYMENT_PROVIDER_UNAVAILABLE');
  });

  it('refund.* events → refund.updated with the refund id, status, our key and the payment intent', async () => {
    const env = await paidCheckout();
    const k = key('refund');
    const r = await env.gateway.refund({
      idempotencyKey: k,
      providerRef: env.ref,
      amount: USD(150),
    });
    const parse = (event: Record<string, unknown>) =>
      env.adapter.parseWebhook(env.mock.deliver(event, { secret: WHSEC }));
    const created = await parse(env.mock.refundObjectEvent('refund.created', r.refundRef));
    expect(created).toMatchObject({
      kind: 'refund.updated',
      providerRef: r.payment.traceId,
      amount: { amountMinor: 150, currency: 'USD' },
      refund: { refundRef: r.refundRef, status: 'succeeded', refundKey: k },
    });
    // A one-time payment's intent has no invoice: the lookup finds none and adds no related ref.
    expect(created.relatedRefs ?? []).toEqual([]);
    env.mock.setRefundStatus(r.refundRef, 'failed');
    const failed = await parse(env.mock.refundObjectEvent('refund.failed', r.refundRef));
    expect(failed.refund).toMatchObject({ status: 'failed' });
    env.mock.setRefundStatus(r.refundRef, 'canceled');
    const legacy = await parse(env.mock.refundObjectEvent('charge.refund.updated', r.refundRef));
    expect(legacy.refund).toMatchObject({ status: 'canceled' });
    const dash = env.mock.dashboardRefund(env.ref, 20);
    const outside = await parse(env.mock.refundObjectEvent('refund.created', dash));
    expect(outside.refund).toMatchObject({ refundRef: dash, refundKey: null });
  });

  it('refund events of a subscription payment carry its invoice; malformed ones are ignored', async () => {
    const env = setup();
    const sub = await subscribe(env.gateway);
    env.mock.complete(sub.providerRef);
    const invoiceId = env.mock.sessions.get(sub.providerRef)!.invoice as string;
    const r = await env.gateway.refund({
      idempotencyKey: key('refund'),
      providerRef: invoiceId,
      amount: USD(9),
    });
    const parse = (event: Record<string, unknown>) =>
      env.adapter.parseWebhook(env.mock.deliver(event, { secret: WHSEC }));
    const ev = await parse(env.mock.refundObjectEvent('refund.updated', r.refundRef));
    expect(ev.relatedRefs).toEqual([invoiceId]);
    const odd = env.mock.refundObjectEvent('refund.updated', r.refundRef);
    const object = (odd.data as { object: Record<string, unknown> }).object;
    object.status = 'mystery';
    expect(await parse(odd)).toMatchObject({
      kind: 'event.ignored',
      ignoredReason: 'unknown_refund_status',
    });
    object.status = 'succeeded';
    object.currency = 'eur';
    expect(await parse(odd)).toMatchObject({
      kind: 'event.ignored',
      ignoredReason: 'unsupported_currency',
    });
    object.currency = 'usd';
    object.payment_intent = null;
    expect(await parse(odd)).toMatchObject({
      kind: 'event.ignored',
      ignoredReason: 'no_payment_intent',
    });
    expect(
      lifecycleEventFor({ source: 'webhook', kind: 'refund.updated', purpose: 'initial' }),
    ).toBeNull();
  });
});

describe('Stripe configuration (refuses to boot unsafely; never echoes secrets)', () => {
  const env = (extra: Record<string, string>) =>
    paymentsEnvSchema.parse({
      PAYMENTS_PROVIDER_USD: 'stripe',
      PAYMENTS_STRIPE_SECRET_KEY: KEY,
      PAYMENTS_STRIPE_WEBHOOK_SECRET: WHSEC,
      ...extra,
    });
  const resolve = (extra: Record<string, string> = {}, nodeEnv = 'test') =>
    resolvePaymentsConfig({ ...env(extra), NODE_ENV: nodeEnv });

  it('defaults to test mode; keeps key and secrets off the enumerable config', () => {
    const config = resolve({
      PAYMENTS_STRIPE_WEBHOOK_SECRET: `${WHSEC}, ${WHSEC_OLD}`,
      PAYMENTS_STRIPE_PRICE_PRO_MONTHLY: PRICE_MONTH,
    });
    expect(config.routes.USD).toBe('stripe');
    expect(config.routes.IRR).toBe('none');
    expect(config.stripe).toMatchObject({
      mode: 'test',
      productionApproved: false,
      prices: { month: PRICE_MONTH },
    });
    expect(config.stripe!.webhookSecrets).toEqual([WHSEC, WHSEC_OLD]);
    const text = JSON.stringify(config);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain('whsec');
    const registry = createPaymentRegistry(config);
    expect(registry.forCurrency('USD').id).toBe('stripe');
    expect(registry.forCurrency('IRR').id).toBe('none');
  });

  it('live mode or a live key refuses to boot without PAYMENTS_STRIPE_PRODUCTION_APPROVED=true', () => {
    expect(() =>
      resolve({ PAYMENTS_STRIPE_MODE: 'live', PAYMENTS_STRIPE_SECRET_KEY: LIVE_KEY }, 'production'),
    ).toThrow(/PRODUCTION_APPROVED=true/);
    expect(() => resolve({ PAYMENTS_STRIPE_SECRET_KEY: LIVE_KEY })).toThrow(
      /PRODUCTION_APPROVED=true/,
    );
    const ok = resolve(
      {
        PAYMENTS_STRIPE_MODE: 'live',
        PAYMENTS_STRIPE_SECRET_KEY: LIVE_KEY,
        PAYMENTS_STRIPE_PRODUCTION_APPROVED: 'true',
      },
      'production',
    );
    expect(ok.stripe).toMatchObject({ mode: 'live', productionApproved: true });
    // Approved, but the key's mode must still match the configured mode.
    expect(() =>
      resolve(
        { PAYMENTS_STRIPE_MODE: 'live', PAYMENTS_STRIPE_PRODUCTION_APPROVED: 'true' },
        'production',
      ),
    ).toThrow(/must be a live key/);
  });

  it('refuses test mode in production, missing or malformed secrets, bad price ids and IRR routing', () => {
    expect(() => resolve({}, 'production')).toThrow(/NODE_ENV=production/);
    expect(() => resolve({ PAYMENTS_STRIPE_SECRET_KEY: '' })).toThrow(
      /PAYMENTS_STRIPE_SECRET_KEY must be set/,
    );
    expect(() => resolve({ PAYMENTS_STRIPE_WEBHOOK_SECRET: '' })).toThrow(
      /PAYMENTS_STRIPE_WEBHOOK_SECRET/,
    );
    expect(() => resolve({ PAYMENTS_STRIPE_WEBHOOK_SECRET: 'not-a-secret' })).toThrow(/whsec_/);
    expect(() => resolve({ PAYMENTS_STRIPE_PRICE_PRO_YEARLY: 'prod_X' })).toThrow(
      /PAYMENTS_STRIPE_PRICE_PRO_YEARLY/,
    );
    expect(() => resolve({ PAYMENTS_PROVIDER_IRR: 'stripe' })).toThrow(
      /PAYMENTS_PROVIDER_IRR=stripe/,
    );
    const bads: Record<string, string>[] = [
      { PAYMENTS_STRIPE_SECRET_KEY: `${KEY}?` },
      { PAYMENTS_STRIPE_MODE: 'live' },
    ];
    for (const bad of bads) {
      try {
        resolve(bad);
      } catch (error) {
        expect(error).toBeInstanceOf(PaymentsConfigError);
        expect(String(error)).not.toContain(KEY);
      }
    }
  });
});

describe('ADR-0077 amendment (P9-06): getSubscription and createPortalSession on every gateway', () => {
  it('the fake looks its subscriptions up and has no portal; none is unavailable', async () => {
    const fake = createPaymentGateway(new FakePaymentAdapter());
    const sub = await fake.createSubscription({
      idempotencyKey: key('fsub'),
      amount: USD(499),
      interval: 'month',
      reference: 'r',
      returnUrl: RETURN,
    });
    expect((await fake.getSubscription({ providerRef: sub.providerRef })).providerRef).toBe(
      sub.providerRef,
    );
    expect((await errorOf(fake.getSubscription({ providerRef: 'nope-nope' }))).code).toBe(
      'PAYMENT_NOT_FOUND',
    );
    const portal = await errorOf(
      fake.createPortalSession({
        idempotencyKey: key('p'),
        customerRef: 'cus_X',
        returnUrl: RETURN,
      }),
    );
    expect(portal.code).toBe('CAPABILITY_NOT_SUPPORTED');
    const none = createPaymentGateway(new NonePaymentAdapter());
    expect((await errorOf(none.getSubscription({ providerRef: 'sub_X' }))).code).toBe(
      'PAYMENT_PROVIDER_UNAVAILABLE',
    );
  });
});

describe('form encoding', () => {
  it('encodes nested objects and arrays the way Stripe expects and the mock parses back', () => {
    const encoded = formEncode({
      a: 1,
      b: { c: 'x y', d: [{ e: true }, { f: null }] },
      g: undefined,
    });
    expect(decodeURIComponent(encoded)).toBe('a=1&b[c]=x+y&b[d][0][e]=true');
    expect(parseStripeForm(encoded)).toEqual({ a: '1', b: { c: 'x y', d: [{ e: 'true' }] } });
  });
});
