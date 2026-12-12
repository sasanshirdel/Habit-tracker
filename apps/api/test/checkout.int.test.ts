import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type {
  AccountPlan,
  BillingPaymentList,
  BillingPaymentView,
  CheckoutOptions,
  CheckoutStarted,
} from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import {
  STRIPE_SIGNATURE_HEADER,
  createStripeTestMock,
  createZarinpalSandboxMock,
  type WebhookRequest,
} from '@habit/payments';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type * as BillingModule from '../src/modules/billing/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P9-08, ADR-0082): the checkout and customer billing portal routes on a
// real PostgreSQL + Redis, with both payment channels configured and their HTTP mocked — IRR on
// the Zarinpal sandbox mock (manual renewal), USD on the Stripe test-mode mock (auto renewal).
// Journeys: subscribe → provider → return callback → pro (PRD §12 journeys 12–13); renew early;
// cancel and resume (journey 14); coupons; refusals; history and receipts.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const WEB = 'http://127.0.0.1:3100';
const API = 'http://127.0.0.1:4100';
const MERCHANT = randomUUID();
const KEY = 'sk_test_CheckoutIntegrationKey0000000001';
const WHSEC = 'whsec_CheckoutIntegrationSecret000000000001';
const PRICE_ID = 'price_CheckoutProMonthly';
const IRR_MONTH = 3_000_000;
const USD_MONTH = 499;
const DAY = 86_400_000;

describe('Checkout and billing portal (P9-08, providers mocked)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let billing: typeof BillingModule;
  const zarinpal = createZarinpalSandboxMock({ passthrough: globalThis.fetch });
  const stripe = createStripeTestMock({
    secretKey: KEY,
    prices: { [PRICE_ID]: { amount: USD_MONTH, interval: 'month' } },
    passthrough: zarinpal.fetch,
  });
  const priceBackup: { id: string; active: boolean; placeholder: boolean }[] = [];
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `192.0.2.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `checkout.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'fa', timezone: 'Asia/Tehran' })
      .expect(202);
    const res = await http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD })
      .expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    return { id, cookie, csrf: res.body.csrfToken as string };
  }
  type Signed = Awaited<ReturnType<typeof signedUp>>;

  const post = (who: Signed, path: string, body?: object) =>
    http()
      .post(`/api/v1${path}`)
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', who.csrf)
      .set('X-Forwarded-For', freshIp())
      .send(body);
  const get = (who: Signed, path: string) =>
    http().get(`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);

  const checkout = (
    who: Signed,
    over: Partial<{
      planKey: string;
      interval: string;
      currency: string;
      couponCode: string;
      checkoutKey: string;
    }> = {},
  ) =>
    post(who, '/billing/checkout', {
      planKey: 'pro',
      interval: 'month',
      currency: 'IRR',
      checkoutKey: randomUUID(),
      ...over,
    });

  const planOf = async (who: Signed) =>
    (await get(who, '/account/plan').expect(200)).body as AccountPlan;
  const authorityOf = (url: string) => url.split('/').pop()!;
  const zarinpalReturn = (authority: string) =>
    http()
      .get(`/api/v1/billing/callback/zarinpal?Authority=${authority}&Status=OK`)
      .set('X-Forwarded-For', freshIp());

  /** Pays an IRR checkout at the (mock) bank and comes back through the callback. */
  async function payIrr(started: CheckoutStarted) {
    const authority = authorityOf(started.redirectUrl);
    zarinpal.pay(authority);
    const res = await zarinpalReturn(authority).expect(303);
    return res.headers.location as string;
  }

  const deliverStripe = (event: Record<string, unknown>) => {
    const req: WebhookRequest = stripe.deliver(event, { secret: WHSEC });
    return http()
      .post('/api/v1/billing/webhooks/stripe')
      .set('X-Forwarded-For', freshIp())
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', req.headers[STRIPE_SIGNATURE_HEADER]!)
      .send(req.rawBody);
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}checkout`;
    process.env.TRUST_PROXY = '1';
    process.env.WEB_APP_URL = WEB;
    process.env.API_PUBLIC_URL = API;
    process.env.PAYMENTS_PROVIDER_IRR = 'zarinpal';
    process.env.PAYMENTS_ZARINPAL_MERCHANT_ID = MERCHANT;
    process.env.PAYMENTS_PROVIDER_USD = 'stripe';
    process.env.PAYMENTS_STRIPE_SECRET_KEY = KEY;
    process.env.PAYMENTS_STRIPE_WEBHOOK_SECRET = WHSEC;
    process.env.PAYMENTS_STRIPE_PRICE_PRO_MONTHLY = PRICE_ID;
    vi.stubGlobal('fetch', stripe.fetch);
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    billing = await import('../src/modules/billing/index.js');
    const logger = new JsonLogger({
      service: 'api',
      level: 'error',
      format: 'json',
      includeErrorMessages: false,
      write: () => undefined,
    });
    app = await createApp(AppModule, { logger });
    await app.init();
    await awaitAppReady(app);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    // Offer the seeded pro month / year prices for this file only (restored in afterAll).
    const prices = await db.planPrice.findMany({
      where: {
        planVersion: { status: 'published', plan: { key: 'pro' } },
        interval: { in: ['month', 'year'] },
      },
      select: { id: true, active: true, placeholder: true },
    });
    priceBackup.push(...prices);
    await db.planPrice.updateMany({
      where: { id: { in: prices.map((p) => p.id) } },
      data: { active: true, placeholder: false },
    });
  }, 60_000);

  beforeEach(() => {
    zarinpal.fault(null);
    stripe.fault(null);
  });

  afterAll(async () => {
    if (db) {
      for (const p of priceBackup) {
        await db.planPrice.update({
          where: { id: p.id },
          data: { active: p.active, placeholder: p.placeholder },
        });
      }
      await db.couponRedemption.updateMany({
        where: { status: 'reserved' },
        data: { status: 'released', releasedAt: new Date(), releaseReason: 'canceled' },
      });
      // Leave no pending payment of these providers for later files' reconciliation runs.
      await db.payment.updateMany({
        where: { status: 'pending', user: { email: { startsWith: 'checkout.' } } },
        data: { status: 'canceled', nextCheckAt: null },
      });
    }
    await app?.close();
    await db?.$disconnect();
    vi.unstubAllGlobals();
    for (const name of [
      'TRUST_PROXY',
      'WEB_APP_URL',
      'API_PUBLIC_URL',
      'PAYMENTS_PROVIDER_IRR',
      'PAYMENTS_ZARINPAL_MERCHANT_ID',
      'PAYMENTS_PROVIDER_USD',
      'PAYMENTS_STRIPE_SECRET_KEY',
      'PAYMENTS_STRIPE_WEBHOOK_SECRET',
      'PAYMENTS_STRIPE_PRICE_PRO_MONTHLY',
    ]) {
      delete process.env[name];
    }
  });

  it('needs a session and the CSRF token', async () => {
    await http().get('/api/v1/billing/payments').expect(401);
    const me = await signedUp('csrf');
    await http()
      .post('/api/v1/billing/checkout')
      .set('Cookie', me.cookie)
      .set('Origin', ORIGIN)
      .send({ planKey: 'pro', interval: 'month', currency: 'IRR', checkoutKey: randomUUID() })
      .expect(403);
  });

  it('lists the payable currencies and which renew by themselves', async () => {
    const me = await signedUp('options');
    const body = (await get(me, '/billing/checkout/options').expect(200)).body as CheckoutOptions;
    expect(body).toEqual({ currencies: ['IRR', 'USD'], autoRenewal: ['USD'] });
  });

  it('IRR: checkout → Zarinpal → callback → pro; history and receipt (journeys 12–13)', async () => {
    const me = await signedUp('irr');
    expect((await planOf(me)).plan?.key).toBe('free');

    const started = (await checkout(me).expect(201)).body as CheckoutStarted;
    expect(started).toMatchObject({
      provider: 'zarinpal',
      purpose: 'initial',
      renewal: 'manual',
      amountMinor: IRR_MONTH,
      currency: 'IRR',
    });
    expect(started.redirectUrl).toMatch(/^https:\/\/sandbox\.zarinpal\.com\/pg\/StartPay\//);
    // The provider got our callback URL on the API's public origin, and our amount.
    const req = zarinpal.calls.find(
      (c) =>
        c.path === '/pg/v4/payment/request.json' &&
        c.body.callback_url === `${API}/api/v1/billing/callback/zarinpal`,
    );
    expect(req?.body).toMatchObject({ amount: IRR_MONTH, currency: 'IRR' });

    const row = await db.payment.findUniqueOrThrow({ where: { id: started.paymentId } });
    expect(row).toMatchObject({
      userId: me.id,
      provider: 'zarinpal',
      status: 'pending',
      purpose: 'initial',
      planKey: 'pro',
      amountMinor: BigInt(IRR_MONTH),
      // P10-06: the interval bought, for MRR / ARR.
      billingInterval: 'month',
    });
    expect(row.periodEndsAt!.getTime()).toBeGreaterThan(Date.now() + 27 * DAY);

    expect(await payIrr(started)).toBe(`${WEB}/settings/billing?payment=succeeded`);
    const plan = await planOf(me);
    expect(plan.plan?.key).toBe('pro');
    expect(plan.assignment).toMatchObject({ status: 'active', renewal: 'manual' });

    const list = (await get(me, '/billing/payments').expect(200)).body as BillingPaymentList;
    expect(list.payments).toHaveLength(1);
    expect(list.payments[0]).toMatchObject({
      id: started.paymentId,
      status: 'succeeded',
      amountMinor: IRR_MONTH,
      discountMinor: 0,
      couponCode: null,
      currency: 'IRR',
    });
    const receipt = (await get(me, `/billing/payments/${started.paymentId}`).expect(200))
      .body as BillingPaymentView;
    expect(receipt.settledAt).not.toBeNull();

    // Someone else's payment is not found; a malformed id is a validation error.
    const other = await signedUp('irr-other');
    await get(other, `/billing/payments/${started.paymentId}`).expect(404);
    await get(other, '/billing/payments/not-a-uuid').expect(400);
  });

  it('renews early: the next period starts at the current end; other plans and currencies are refused', async () => {
    const me = await signedUp('renew');
    await payIrr((await checkout(me).expect(201)).body as CheckoutStarted);
    const endsAt = new Date((await planOf(me)).assignment!.endsAt!);

    // Never mixed: renewals stay in the currency paid before.
    const mixed = await checkout(me, { currency: 'USD' }).expect(409);
    expect(mixed.body.error).toMatchObject({
      code: 'CHECKOUT_NOT_ALLOWED',
      details: { reason: 'currency_mismatch' },
    });
    const otherPlan = await checkout(me, { planKey: 'team' }).expect(409);
    expect(otherPlan.body.error.details).toEqual({ reason: 'plan_change' });

    const renewal = (await checkout(me).expect(201)).body as CheckoutStarted;
    expect(renewal.purpose).toBe('renewal');
    await payIrr(renewal);
    const after = new Date((await planOf(me)).assignment!.endsAt!);
    expect(after.getTime()).toBeGreaterThan(endsAt.getTime() + 27 * DAY);
    const events = await db.subscriptionEvent.findMany({
      where: { userId: me.id },
      orderBy: { occurredAt: 'asc' },
    });
    expect(events.map((e) => e.event)).toEqual(['activate', 'renew']);
  });

  it('refuses a second checkout while one is open, and a reused key', async () => {
    const me = await signedUp('open');
    const key = randomUUID();
    const first = (await checkout(me, { checkoutKey: key }).expect(201)).body as CheckoutStarted;
    const again = await checkout(me, { checkoutKey: key }).expect(409);
    expect(again.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const second = await checkout(me).expect(409);
    expect(second.body.error).toMatchObject({
      code: 'CHECKOUT_IN_PROGRESS',
      details: { paymentId: first.paymentId },
    });
    expect(await db.payment.count({ where: { userId: me.id } })).toBe(1);
  });

  it('a provider failure charges nothing, writes nothing and releases the coupon', async () => {
    const me = await signedUp('fault');
    const coupon = await billing.createCoupon(
      db,
      {
        code: `FAULT${seq}${Date.now() % 100000}`,
        percentOff: 20,
      } as BillingModule.CouponCreateInput,
      'ops@example.test',
    );
    zarinpal.fault('http_500');
    const res = await checkout(me, { couponCode: coupon.code }).expect((r) => {
      expect([502, 503]).toContain(r.status);
    });
    expect(['PAYMENT_PROVIDER_ERROR', 'PAYMENT_UNAVAILABLE']).toContain(res.body.error.code);
    expect(await db.payment.count({ where: { userId: me.id } })).toBe(0);
    const held = await db.couponRedemption.findMany({ where: { userId: me.id } });
    expect(held.map((h) => h.status)).toEqual(['released']);
  });

  it('a coupon is priced on the server, reserved, linked and redeemed with the payment', async () => {
    const me = await signedUp('coupon');
    const coupon = await billing.createCoupon(
      db,
      {
        code: `SAVE${seq}${Date.now() % 100000}`,
        percentOff: 20,
      } as BillingModule.CouponCreateInput,
      'ops@example.test',
    );
    const started = (await checkout(me, { couponCode: coupon.code.toLowerCase() }).expect(201))
      .body as CheckoutStarted;
    expect(started.amountMinor).toBe(IRR_MONTH * 0.8);
    expect(started.renewal).toBe('manual');
    await payIrr(started);
    const receipt = (await get(me, `/billing/payments/${started.paymentId}`).expect(200))
      .body as BillingPaymentView;
    expect(receipt).toMatchObject({
      amountMinor: IRR_MONTH * 0.8,
      discountMinor: IRR_MONTH * 0.2,
      couponCode: coupon.code,
      status: 'succeeded',
    });
    const redemption = await db.couponRedemption.findFirstOrThrow({ where: { userId: me.id } });
    expect(redemption).toMatchObject({ status: 'redeemed', paymentId: started.paymentId });

    const bad = await checkout(me, { couponCode: 'NOSUCHCODE1' }).expect(422);
    expect(bad.body.error.code).toBe('COUPON_INVALID');
  });

  it('refuses a price that is not on sale', async () => {
    const me = await signedUp('lifetime');
    const res = await checkout(me, { interval: 'lifetime' }).expect(422);
    expect(res.body.error.code).toBe('PRICE_NOT_OFFERED');
  });

  it('cancel keeps the plan to the period end; resume undoes it (journey 14)', async () => {
    const me = await signedUp('cancel');
    await post(me, '/billing/subscription/cancel').expect(409);
    await payIrr((await checkout(me).expect(201)).body as CheckoutStarted);

    await post(me, '/billing/subscription/cancel').expect(204);
    let plan = await planOf(me);
    expect(plan.assignment?.status).toBe('canceled');
    expect(plan.plan?.key).toBe('pro');
    // A canceled subscription is resumed, not bought again.
    const buy = await checkout(me).expect(409);
    expect(buy.body.error.details).toEqual({ reason: 'canceled' });

    await post(me, '/billing/subscription/resume').expect(204);
    plan = await planOf(me);
    expect(plan.assignment?.status).toBe('active');
    await post(me, '/billing/subscription/resume').expect(409);
    // No provider portal for a manual-renewal subscription.
    await post(me, '/billing/portal').expect(404);
  });

  it('USD: a Stripe subscription renews by itself; cancel goes to Stripe; the portal opens', async () => {
    const me = await signedUp('usd');
    const started = (await checkout(me, { currency: 'USD' }).expect(201)).body as CheckoutStarted;
    expect(started).toMatchObject({
      provider: 'stripe',
      purpose: 'initial',
      renewal: 'auto',
      amountMinor: USD_MONTH,
      currency: 'USD',
    });
    const sessionId = (await db.payment.findUniqueOrThrow({ where: { id: started.paymentId } }))
      .providerRef;
    stripe.complete(sessionId);
    await deliverStripe(stripe.event('checkout.session.completed', sessionId)).expect(200);
    expect((await planOf(me)).plan?.key).toBe('pro');

    // Managed at the provider from now on.
    const again = await checkout(me, { currency: 'USD' }).expect(409);
    expect(again.body.error.details).toEqual({ reason: 'provider_subscription' });
    const portal = await post(me, '/billing/portal').expect(200);
    expect(portal.body.url).toMatch(/^https:\/\//);

    await post(me, '/billing/subscription/cancel').expect(204);
    const subId = stripe.sessions.get(sessionId)!.subscription as string;
    expect(stripe.subscriptions.get(subId)?.cancel_at_period_end).toBe(true);
    expect((await planOf(me)).assignment?.status).toBe('canceled');
    await post(me, '/billing/subscription/resume').expect(409);
  });
});
