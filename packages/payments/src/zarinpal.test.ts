import { describe, expect, it } from 'vitest';
import {
  replyCode,
  ZARINPAL_CAPABILITIES,
  ZARINPAL_HOSTS,
  ZARINPAL_MAX_AMOUNT_RIALS,
  ZarinpalPaymentAdapter,
  type ZarinpalAdapterOptions,
} from './adapters/zarinpal.js';
import { createZarinpalSandboxMock } from './adapters/zarinpal-sandbox-mock.js';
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
import { money } from './money.js';
import { redactPaymentPayload } from './redact.js';

// Zarinpal adapter (backlog P9-05, ADR-0079). Every test runs the real adapter against the
// in-memory sandbox mock passed as its `fetch`: no socket is opened, ever.
const MERCHANT = '1344b5d4-0048-11e8-94db-005056a205be';
const RETURN = 'https://api.example.invalid/api/v1/billing/callback/zarinpal';
const IRR = (n: number) => money(n, 'IRR');

function setup(options: Partial<ZarinpalAdapterOptions> = {}) {
  const mock = createZarinpalSandboxMock();
  const adapter = new ZarinpalPaymentAdapter({
    merchantId: MERCHANT,
    mode: 'sandbox',
    fetch: mock.fetch,
    ...options,
  });
  const log: PaymentCallEvent[] = [];
  const gateway = createPaymentGateway(adapter, { log: (e) => log.push(e) });
  return { mock, adapter, gateway, log };
}

let keySeq = 0;
const key = (label: string) => `zp-${label}-${String((keySeq += 1)).padStart(5, '0')}`;

async function errorOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (isPaymentError(error)) return error;
    throw error;
  }
  throw new Error('expected a PaymentError');
}

async function checkout(gateway: ReturnType<typeof setup>['gateway'], amount = 1_990_000) {
  return gateway.createCheckout({
    idempotencyKey: key('chk'),
    amount: IRR(amount),
    purpose: 'initial',
    reference: `ref-${keySeq}`,
    returnUrl: RETURN,
  });
}

describe('zarinpal: request (PaymentRequest → StartPay)', () => {
  it('sends merchant, integer amount, the explicit currency, callback and metadata', async () => {
    const { mock, gateway } = setup();
    const session = await checkout(gateway);
    expect(session).toMatchObject({
      provider: 'zarinpal',
      status: 'pending',
      amount: { amountMinor: 1_990_000, currency: 'IRR' },
      expiresAt: null,
    });
    expect(session.providerRef).toMatch(/^S\d{35}$/);
    expect(session.redirectUrl).toBe(
      `https://sandbox.zarinpal.com/pg/StartPay/${session.providerRef}`,
    );
    expect(mock.calls).toHaveLength(1);
    expect(mock.calls[0]!.url).toBe('https://sandbox.zarinpal.com/pg/v4/payment/request.json');
    expect(mock.calls[0]!.body).toEqual({
      merchant_id: MERCHANT,
      amount: 1_990_000,
      currency: 'IRR',
      callback_url: RETURN,
      description: 'Habit Tracker subscription',
      metadata: { order_id: expect.stringMatching(/^ref-/), auto_verify: false },
    });
  });

  it('IRT mode sends Toman (rials ÷ 10) and refuses amounts that are not whole Toman', async () => {
    const { mock, gateway } = setup({ currency: 'IRT' });
    await checkout(gateway, 1_990_000);
    expect(mock.calls[0]!.body).toMatchObject({ amount: 199_000, currency: 'IRT' });
    const error = await errorOf(checkout(gateway, 1_990_005));
    expect(error.code).toBe('PAYMENT_INVALID_REQUEST');
    expect(error.details).toMatchObject({ reason: 'not_whole_toman' });
    expect(mock.calls).toHaveLength(1);
  });

  it('production mode talks to payment.zarinpal.com and requires an https callback', async () => {
    const { mock, gateway } = setup({ mode: 'production' });
    const session = await checkout(gateway);
    expect(mock.calls[0]!.url).toBe('https://payment.zarinpal.com/pg/v4/payment/request.json');
    expect(session.redirectUrl.startsWith(`${ZARINPAL_HOSTS.production}/pg/StartPay/`)).toBe(true);
    const insecure = await errorOf(
      gateway.createCheckout({
        idempotencyKey: key('chk'),
        amount: IRR(1_000_000),
        purpose: 'initial',
        reference: 'ref-http',
        returnUrl: 'http://api.example.invalid/cb',
      }),
    );
    expect(insecure.details).toMatchObject({ field: 'returnUrl', reason: 'https_required' });
  });

  it('refuses USD, amounts above Zarinpal’s maximum and relative return URLs before any call', async () => {
    const { mock, gateway } = setup();
    expect(
      (
        await errorOf(
          gateway.createCheckout({
            idempotencyKey: key('chk'),
            amount: money(499, 'USD'),
            purpose: 'initial',
            reference: 'ref-usd',
            returnUrl: RETURN,
          }),
        )
      ).code,
    ).toBe('CAPABILITY_NOT_SUPPORTED');
    expect(
      (await errorOf(checkout(gateway, ZARINPAL_MAX_AMOUNT_RIALS + 10))).details,
    ).toMatchObject({ reason: 'above_provider_maximum' });
    const relative = await errorOf(
      gateway.createCheckout({
        idempotencyKey: key('chk'),
        amount: IRR(1_000_000),
        purpose: 'initial',
        reference: 'ref-rel',
        returnUrl: '/billing/return',
      }),
    );
    expect(relative.details).toMatchObject({ field: 'returnUrl', reason: 'not_absolute' });
    expect(mock.calls).toHaveLength(0);
  });

  it('replays an idempotency key without a second request; a failed request can be retried', async () => {
    const { mock, gateway } = setup();
    const input = {
      idempotencyKey: key('idem'),
      amount: IRR(1_000_000),
      purpose: 'initial' as const,
      reference: 'ref-idem',
      returnUrl: RETURN,
    };
    const [a, b] = await Promise.all([
      gateway.createCheckout(input),
      gateway.createCheckout(input),
    ]);
    expect(b.providerRef).toBe(a.providerRef);
    expect(mock.calls).toHaveLength(1);
    expect((await errorOf(gateway.createCheckout({ ...input, reference: 'other' }))).code).toBe(
      'IDEMPOTENCY_KEY_REUSED',
    );
    mock.failNext('request', -12);
    const retryInput = { ...input, idempotencyKey: key('idem') };
    expect((await errorOf(gateway.createCheckout(retryInput))).code).toBe(
      'PAYMENT_PROVIDER_UNAVAILABLE',
    );
    const retried = await gateway.createCheckout(retryInput);
    expect(retried.providerRef).toMatch(/^S/);
  });
});

describe('zarinpal: verify (server-side, never the query string)', () => {
  it('100 then 101 are both succeeded; card_pan and card_hash never leave the adapter', async () => {
    const { mock, gateway } = setup();
    const session = await checkout(gateway);
    mock.pay(session.providerRef);
    const first = await gateway.verifyReturn({
      idempotencyKey: key('vfy'),
      providerRef: session.providerRef,
      expectedAmount: IRR(1_990_000),
      returnParams: { Authority: session.providerRef, Status: 'NOK' },
    });
    expect(first).toMatchObject({
      provider: 'zarinpal',
      status: 'succeeded',
      amount: { amountMinor: 1_990_000, currency: 'IRR' },
      refunded: { amountMinor: 0, currency: 'IRR' },
      failureCode: null,
    });
    expect(first.traceId).toMatch(/^\d+$/);
    const again = await gateway.getPaymentStatus({
      providerRef: session.providerRef,
      expectedAmount: IRR(1_990_000),
    });
    expect(again.status).toBe('succeeded');
    expect(mock.payments.get(session.providerRef)!.verifications).toBe(2);
    const text = JSON.stringify([first, again]);
    expect(text).not.toMatch(/card|5995|1EBE3EBE/i);
    const verify = mock.calls.find((c) => c.path.endsWith('/verify.json'))!;
    expect(verify.body).toEqual({
      merchant_id: MERCHANT,
      amount: 1_990_000,
      authority: session.providerRef,
    });
  });

  it('a forged Status=OK on an unpaid payment stays declined (verify -51 → inquiry FAILED)', async () => {
    const { mock, gateway } = setup();
    const session = await checkout(gateway);
    mock.fail(session.providerRef);
    const result = await gateway.verifyReturn({
      idempotencyKey: key('vfy'),
      providerRef: session.providerRef,
      expectedAmount: IRR(1_990_000),
      returnParams: { Authority: session.providerRef, Status: 'OK' },
    });
    expect(result).toMatchObject({ status: 'declined', failureCode: 'payment_failed' });
    expect(mock.calls.map((c) => c.path.split('/').pop())).toEqual([
      'request.json',
      'verify.json',
      'inquiry.json',
    ]);
  });

  it('IN_BANK is pending, REVERSED is canceled', async () => {
    const { mock, gateway } = setup();
    const session = await checkout(gateway);
    const expectedAmount = IRR(1_990_000);
    const pending = await gateway.getPaymentStatus({
      providerRef: session.providerRef,
      expectedAmount,
    });
    expect(pending.status).toBe('pending');
    mock.reverse(session.providerRef);
    expect(
      await gateway.getPaymentStatus({ providerRef: session.providerRef, expectedAmount }),
    ).toMatchObject({ status: 'canceled', failureCode: 'reversed' });
  });

  it('an amount mismatch is refused (-50 from Zarinpal, or locally before any call)', async () => {
    const { mock, gateway, adapter } = setup();
    const session = await checkout(gateway);
    mock.pay(session.providerRef);
    // Known authority: refused locally, nothing sent to Zarinpal.
    const local = await errorOf(
      gateway.verifyReturn({
        idempotencyKey: key('vfy'),
        providerRef: session.providerRef,
        expectedAmount: IRR(1_000_000),
      }),
    );
    expect(local.code).toBe('PAYMENT_INVALID_REQUEST');
    expect(local.details).toMatchObject({ reason: 'amount_mismatch' });
    expect(mock.calls).toHaveLength(1);
    // A fresh adapter (another process): Zarinpal answers -50 and nothing is captured.
    const other = new ZarinpalPaymentAdapter({
      merchantId: MERCHANT,
      mode: 'sandbox',
      fetch: mock.fetch,
    });
    const remote = await errorOf(
      createPaymentGateway(other).getPaymentStatus({
        providerRef: session.providerRef,
        expectedAmount: IRR(1_000_000),
      }),
    );
    expect(remote.details).toMatchObject({ reason: 'amount_mismatch' });
    expect(mock.payments.get(session.providerRef)!.status).toBe('PAID');
    expect(adapter.mode).toBe('sandbox');
  });

  it('getPaymentStatus needs the expected amount; unknown or malformed authorities are not found', async () => {
    const { mock, gateway } = setup();
    expect(
      (await errorOf(gateway.getPaymentStatus({ providerRef: 'S'.padEnd(36, '9') }))).details,
    ).toMatchObject({ field: 'expectedAmount', reason: 'required_by_provider' });
    expect(
      (
        await errorOf(
          gateway.getPaymentStatus({
            providerRef: 'S'.padEnd(36, '9'),
            expectedAmount: IRR(1_000_000),
          }),
        )
      ).code,
    ).toBe('PAYMENT_NOT_FOUND');
    expect(
      (
        await errorOf(
          gateway.getPaymentStatus({ providerRef: '../x', expectedAmount: IRR(1_000_000) }),
        )
      ).code,
    ).toBe('PAYMENT_NOT_FOUND');
    expect(mock.calls).toHaveLength(1);
  });
});

describe('zarinpal: transport and error mapping', () => {
  it('network failures and timeouts are retryable PAYMENT_PROVIDER_UNAVAILABLE', async () => {
    const { mock, gateway } = setup();
    mock.fault('network');
    const network = await errorOf(checkout(gateway));
    expect(network).toMatchObject({ code: 'PAYMENT_PROVIDER_UNAVAILABLE', retryable: true });
    expect(network.details).toEqual({ reason: 'network' });
    mock.fault('timeout');
    expect((await errorOf(checkout(gateway))).details).toEqual({ reason: 'timeout' });
    mock.fault('http_500');
    expect((await errorOf(checkout(gateway))).details).toEqual({
      reason: 'http_error',
      httpStatus: 502,
    });
    mock.fault('html');
    expect(await errorOf(checkout(gateway))).toMatchObject({
      code: 'PAYMENT_PROVIDER_ERROR',
      details: { reason: 'malformed_response', httpStatus: 200 },
    });
  });

  it('aborts a hanging call after the configured timeout', async () => {
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error));
      })) as typeof fetch;
    const adapter = new ZarinpalPaymentAdapter({
      merchantId: MERCHANT,
      mode: 'sandbox',
      fetch: hanging,
      timeoutMs: 20,
    });
    const error = await errorOf(
      createPaymentGateway(adapter).getPaymentStatus({
        providerRef: 'S'.padEnd(36, '1'),
        expectedAmount: IRR(1_000_000),
      }),
    );
    expect(error).toMatchObject({ code: 'PAYMENT_PROVIDER_UNAVAILABLE', retryable: true });
    expect(error.details).toEqual({ reason: 'timeout' });
  });

  it.each([
    [-9, 'PAYMENT_INVALID_REQUEST', false],
    [-10, 'PAYMENT_PROVIDER_UNAVAILABLE', false],
    [-11, 'PAYMENT_PROVIDER_UNAVAILABLE', false],
    [-12, 'PAYMENT_PROVIDER_UNAVAILABLE', true],
    [-14, 'PAYMENT_PROVIDER_UNAVAILABLE', false],
    [-41, 'PAYMENT_INVALID_REQUEST', false],
    [-99, 'PAYMENT_PROVIDER_ERROR', false],
  ] as const)('request code %i → %s', async (code, expected, retryable) => {
    const { mock, gateway } = setup();
    mock.failNext('request', code);
    const error = await errorOf(checkout(gateway));
    expect(error).toMatchObject({ code: expected, retryable, provider: 'zarinpal' });
    expect(error.details).toMatchObject({ zarinpalCode: code });
  });

  it.each([
    [-52, 'PAYMENT_PROVIDER_ERROR'],
    [-53, 'PAYMENT_NOT_FOUND'],
    [-54, 'PAYMENT_NOT_FOUND'],
    [-55, 'PAYMENT_NOT_FOUND'],
  ] as const)('verify code %i → %s', async (code, expected) => {
    const { mock, gateway } = setup();
    const session = await checkout(gateway);
    mock.failNext('verify', code);
    const error = await errorOf(
      gateway.verifyReturn({
        idempotencyKey: key('vfy'),
        providerRef: session.providerRef,
        expectedAmount: IRR(1_990_000),
      }),
    );
    expect(error.code).toBe(expected);
  });

  it('reads codes from every reply shape Zarinpal documents', () => {
    expect(replyCode({ data: { code: 100, authority: 'A1' }, errors: [] })).toBe(100);
    expect(replyCode({ data: [], errors: { code: -9, message: 'x', validations: [] } })).toBe(-9);
    expect(replyCode({ message: 'Invalid authority', errors: { authority: ['x', '-54'] } })).toBe(
      -54,
    );
    expect(replyCode({ data: {}, errors: { code: '-61' } })).toBe(-61);
    expect(replyCode('<html>')).toBeNull();
    expect(replyCode({ data: {} })).toBeNull();
  });

  it('never puts the merchant id in results, errors or log events', async () => {
    const { mock, gateway, log, adapter } = setup();
    const session = await checkout(gateway);
    mock.failNext('verify', -10);
    const error = await errorOf(
      gateway.verifyReturn({
        idempotencyKey: key('vfy'),
        providerRef: session.providerRef,
        expectedAmount: IRR(1_990_000),
      }),
    );
    const text = JSON.stringify([session, error, error.message, log, adapter, String(adapter)]);
    expect(text).not.toContain(MERCHANT);
    expect(JSON.stringify(redactPaymentPayload({ merchant_id: MERCHANT }))).not.toContain(MERCHANT);
  });

  it('declares no webhooks, recurring or refunds; verifyWebhook is unsupported', async () => {
    const { gateway } = setup();
    expect(supports(ZARINPAL_CAPABILITIES, 'webhooks')).toBe(false);
    expect(gateway.supports('recurring')).toBe(false);
    expect(gateway.supports('refund_full')).toBe(false);
    expect(gateway.supports({ currency: 'IRR' })).toBe(true);
    expect(gateway.supports({ currency: 'USD' })).toBe(false);
    expect(gateway.verifyWebhook({ rawBody: '{}', headers: {} })).toEqual({
      ok: false,
      reason: 'unsupported',
    });
    expect(
      (await errorOf(gateway.refund({ idempotencyKey: key('re'), providerRef: 'S1234567890' })))
        .code,
    ).toBe('CAPABILITY_NOT_SUPPORTED');
  });
});

describe('zarinpal: configuration', () => {
  const base = { NODE_ENV: 'development', PAYMENTS_PROVIDER_IRR: 'zarinpal' };
  const parse = (env: Record<string, string>) => paymentsEnvSchema.parse(env);

  it('routes IRR to zarinpal in sandbox by default, merchant id hidden from serialisation', () => {
    const config = resolvePaymentsConfig({
      ...parse({ ...base, PAYMENTS_ZARINPAL_MERCHANT_ID: MERCHANT }),
      NODE_ENV: 'development',
    });
    expect(config.routes).toEqual({ IRR: 'zarinpal', USD: 'none' });
    expect(config.zarinpal).toMatchObject({
      mode: 'sandbox',
      currency: 'IRR',
      timeoutMs: 10_000,
      productionApproved: false,
    });
    expect(config.zarinpal!.merchantId).toBe(MERCHANT);
    expect(JSON.stringify(config)).not.toContain(MERCHANT);
    const registry = createPaymentRegistry(config);
    expect(registry.forCurrency('IRR').id).toBe('zarinpal');
    expect(registry.forCurrency('USD').enabled).toBe(false);
    expect(registry.byProvider('zarinpal')!.supports('redirect_verify')).toBe(true);
  });

  it('requires a valid merchant UUID and never echoes the value', () => {
    for (const bad of [undefined, '', 'not-a-uuid', `${MERCHANT}x`]) {
      const env = parse({
        ...base,
        ...(bad === undefined ? {} : { PAYMENTS_ZARINPAL_MERCHANT_ID: bad }),
      });
      let message = '';
      try {
        resolvePaymentsConfig({ ...env, NODE_ENV: 'development' });
      } catch (error) {
        expect(error).toBeInstanceOf(PaymentsConfigError);
        message = (error as Error).message;
      }
      expect(message).toContain('PAYMENTS_ZARINPAL_MERCHANT_ID');
      if (bad) expect(message).not.toContain(bad);
    }
  });

  it('production refuses to boot without the owner approval flag', () => {
    const env = {
      ...base,
      PAYMENTS_ZARINPAL_MERCHANT_ID: MERCHANT,
      PAYMENTS_ZARINPAL_MODE: 'production',
    };
    for (const approved of [undefined, 'false']) {
      expect(() =>
        resolvePaymentsConfig({
          ...parse({
            ...env,
            ...(approved ? { PAYMENTS_ZARINPAL_PRODUCTION_APPROVED: approved } : {}),
          }),
          NODE_ENV: 'production',
        }),
      ).toThrow(/PAYMENTS_ZARINPAL_PRODUCTION_APPROVED=true/);
    }
    const approved = resolvePaymentsConfig({
      ...parse({ ...env, PAYMENTS_ZARINPAL_PRODUCTION_APPROVED: 'true' }),
      NODE_ENV: 'production',
    });
    expect(approved.zarinpal).toMatchObject({ mode: 'production', productionApproved: true });
    expect(createPaymentRegistry(approved).forCurrency('IRR').id).toBe('zarinpal');
  });

  it('sandbox is refused with NODE_ENV=production, and zarinpal cannot take USD', () => {
    expect(() =>
      resolvePaymentsConfig({
        ...parse({ ...base, PAYMENTS_ZARINPAL_MERCHANT_ID: MERCHANT }),
        NODE_ENV: 'production',
      }),
    ).toThrow(/sandbox is not allowed with NODE_ENV=production/);
    expect(() =>
      resolvePaymentsConfig({
        ...parse({
          ...base,
          PAYMENTS_PROVIDER_USD: 'zarinpal',
          PAYMENTS_ZARINPAL_MERCHANT_ID: MERCHANT,
        }),
        NODE_ENV: 'development',
      }),
    ).toThrow(/IRR only/);
  });

  it('validates currency, mode and timeout settings', () => {
    expect(() => parse({ PAYMENTS_ZARINPAL_CURRENCY: 'USD' })).toThrow();
    expect(() => parse({ PAYMENTS_ZARINPAL_MODE: 'live' })).toThrow();
    expect(() => parse({ PAYMENTS_ZARINPAL_TIMEOUT_MS: '50' })).toThrow();
    const config = resolvePaymentsConfig({
      ...parse({
        ...base,
        PAYMENTS_ZARINPAL_MERCHANT_ID: MERCHANT,
        PAYMENTS_ZARINPAL_CURRENCY: 'IRT',
        PAYMENTS_ZARINPAL_TIMEOUT_MS: '5000',
      }),
      NODE_ENV: 'test',
    });
    expect(config.zarinpal).toMatchObject({ currency: 'IRT', timeoutMs: 5_000 });
  });
});

describe('conformance kit: zarinpal against the sandbox mock', () => {
  const harness = (currency: 'IRR' | 'IRT') => ({
    create() {
      const mock = createZarinpalSandboxMock();
      const adapter = new ZarinpalPaymentAdapter({
        merchantId: MERCHANT,
        mode: 'sandbox',
        currency,
        fetch: mock.fetch,
      });
      return {
        gateway: createPaymentGateway(adapter),
        driver: {
          scriptOutcome: (
            reference: string,
            outcome: 'succeed' | 'decline' | 'pending' | 'cancel',
          ) => mock.script(reference, outcome),
          settle: (ref: string, outcome: 'succeed' | 'decline' | 'cancel') =>
            outcome === 'succeed' ? mock.pay(ref) : mock.fail(ref),
        },
      };
    },
  });
  describe('IRR on the wire', () => {
    for (const c of paymentAdapterConformance(harness('IRR'))) it(c.name, c.run);
  });
  describe('IRT on the wire', () => {
    for (const c of paymentAdapterConformance(harness('IRT'))) it(c.name, c.run);
  });
});
