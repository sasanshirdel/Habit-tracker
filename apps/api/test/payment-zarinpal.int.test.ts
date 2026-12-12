import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { AccountPlan } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import {
  createZarinpalSandboxMock,
  money,
  type PaymentGateway,
  type PaymentRegistry,
} from '@habit/payments';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type { PaymentsReconcileService as PaymentsReconcileServiceType } from '../src/modules/billing/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P9-05, ADR-0079): the Zarinpal adapter end to end on a real PostgreSQL +
// Redis — sandbox purchase → browser return callback → server-side verify → entitlement
// granted — with Zarinpal's HTTP layer mocked: `globalThis.fetch` is stubbed with the in-memory
// sandbox mock for the Zarinpal hosts only, so CI never opens a connection to Zarinpal.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const WEB = 'http://127.0.0.1:3100';
const MERCHANT = randomUUID();
const DAY = 86_400_000;
const HOUR = 3_600_000;
const PRICE = 3_000_000; // IRR (whole rials) = 300,000 Toman

describe('Zarinpal adapter: purchase → callback → verify → entitlement (HTTP mocked)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let gateway: PaymentGateway;
  let reconciler: PaymentsReconcileServiceType;
  const zarinpal = createZarinpalSandboxMock({ passthrough: globalThis.fetch });
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `203.0.113.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `zarinpal.${label}.${Date.now()}.${++seq}@example.test`;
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
    return { id, cookie };
  }
  type Signed = Awaited<ReturnType<typeof signedUp>>;

  /** A Zarinpal checkout plus our `payments` row for it (what P9-08's checkout will write). */
  async function purchase(who: Signed, opts: { rowAmount?: number; createdAt?: Date } = {}) {
    const key = `checkout-${randomUUID()}`;
    const session = await gateway.createCheckout({
      idempotencyKey: key,
      amount: money(PRICE, 'IRR'),
      purpose: 'initial',
      reference: `sub-${randomUUID()}`,
      returnUrl: 'http://127.0.0.1:4000/api/v1/billing/callback/zarinpal',
    });
    const row = await db.payment.create({
      data: {
        userId: who.id,
        provider: 'zarinpal',
        providerRef: session.providerRef,
        purpose: 'initial',
        planKey: 'pro',
        amountMinor: BigInt(opts.rowAmount ?? PRICE),
        currency: 'IRR',
        idempotencyKey: key,
        periodEndsAt: new Date(Date.now() + 30 * DAY),
        ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
      },
    });
    return { session, row };
  }

  const callback = (query: string) =>
    http().get(`/api/v1/billing/callback/zarinpal${query}`).set('X-Forwarded-For', freshIp());
  const outcome = (res: request.Response) => res.headers.location as string;
  const planOf = async (who: Signed) =>
    (
      (
        await http()
          .get('/api/v1/account/plan')
          .set('Cookie', who.cookie)
          .set('Origin', ORIGIN)
          .expect(200)
      ).body as AccountPlan
    ).plan?.key;
  const historyOf = (userId: string) =>
    db.subscriptionEvent.findMany({ where: { userId }, orderBy: { occurredAt: 'asc' } });
  const paymentOf = (id: string) => db.payment.findUniqueOrThrow({ where: { id } });
  const verifyCalls = (authority: string) =>
    zarinpal.calls.filter((c) => c.path.endsWith('/verify.json') && c.body.authority === authority);

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}zarinpal`;
    process.env.TRUST_PROXY = '1';
    process.env.WEB_APP_URL = WEB;
    process.env.PAYMENTS_PROVIDER_IRR = 'zarinpal';
    process.env.PAYMENTS_ZARINPAL_MERCHANT_ID = MERCHANT;
    vi.stubGlobal('fetch', zarinpal.fetch);
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const billing = await import('../src/modules/billing/index.js');
    const { PrismaService } = await import('../src/database/index.js');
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
    const registry = app.get<PaymentRegistry>(billing.PAYMENT_REGISTRY);
    gateway = registry.forCurrency('IRR');
    reconciler = new billing.PaymentsReconcileService(
      app.get(PrismaService),
      app.get(billing.PaymentWebhookService),
      app.get(billing.SubscriptionLifecycleService),
      registry,
    );
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  beforeEach(() => zarinpal.fault(null));

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    vi.unstubAllGlobals();
    for (const name of [
      'TRUST_PROXY',
      'WEB_APP_URL',
      'PAYMENTS_PROVIDER_IRR',
      'PAYMENTS_ZARINPAL_MERCHANT_ID',
    ]) {
      delete process.env[name];
    }
  });

  it('routes IRR to the sandbox adapter with an explicit IRR amount; USD stays off', async () => {
    expect(gateway.id).toBe('zarinpal');
    expect(gateway.supports({ currency: 'IRR' })).toBe(true);
    expect(gateway.supports('webhooks')).toBe(false);
    expect(gateway.supports('recurring')).toBe(false);
    const me = await signedUp('wire');
    const { session } = await purchase(me);
    expect(session.redirectUrl).toBe(
      `https://sandbox.zarinpal.com/pg/StartPay/${session.providerRef}`,
    );
    const req = zarinpal.calls.find(
      (c) => c.path === '/pg/v4/payment/request.json' && c.body.amount === PRICE,
    );
    expect(req?.url.startsWith('https://sandbox.zarinpal.com/')).toBe(true);
    expect(req?.body).toMatchObject({
      merchant_id: MERCHANT,
      amount: PRICE,
      currency: 'IRR',
      metadata: { auto_verify: false },
    });
  });

  it('sandbox purchase → callback → verified → pro granted, exactly once', async () => {
    const me = await signedUp('happy');
    expect(await planOf(me)).toBe('free');
    const { session, row } = await purchase(me);
    zarinpal.pay(session.providerRef); // the payer completes at the (mock) bank

    const res = await callback(`?Authority=${session.providerRef}&Status=OK`).expect(303);
    expect(outcome(res)).toBe(`${WEB}/settings/billing?payment=succeeded`);
    expect(res.headers['cache-control']).toBe('no-store');

    const payment = await paymentOf(row.id);
    expect(payment).toMatchObject({ status: 'succeeded', failureCode: null, nextCheckAt: null });
    expect(payment.settledAt).not.toBeNull();
    expect(await planOf(me)).toBe('pro');
    const history = await historyOf(me.id);
    expect(history.map((h) => [h.event, h.source, h.eventKey])).toEqual([
      ['activate', 'future_provider', `pay:zarinpal:${session.providerRef}:verify.succeeded`],
    ]);
    // Verify carried our recorded amount, never anything from the query.
    expect(verifyCalls(session.providerRef)[0]!.body).toEqual({
      merchant_id: MERCHANT,
      amount: PRICE,
      authority: session.providerRef,
    });

    // A reload of the return page, and two concurrent ones: nothing more is granted or verified.
    await callback(`?Authority=${session.providerRef}&Status=OK`).expect(303);
    await Promise.all([
      callback(`?Authority=${session.providerRef}&Status=OK`).expect(303),
      callback(`?Authority=${session.providerRef}&Status=NOK`).expect(303),
    ]);
    expect(await historyOf(me.id)).toHaveLength(1);
    expect(verifyCalls(session.providerRef)).toHaveLength(1);
    // The reconciliation leaves a settled payment alone.
    await reconciler.reconcile(new Date(Date.now() + HOUR));
    expect(await historyOf(me.id)).toHaveLength(1);
  });

  it('concurrent first returns verify twice at Zarinpal (100, 101) but grant once', async () => {
    const me = await signedUp('race');
    const { session, row } = await purchase(me);
    zarinpal.pay(session.providerRef);
    const results = await Promise.all([
      callback(`?Authority=${session.providerRef}&Status=OK`).expect(303),
      callback(`?Authority=${session.providerRef}&Status=OK`).expect(303),
    ]);
    for (const r of results) expect(outcome(r)).toBe(`${WEB}/settings/billing?payment=succeeded`);
    expect((await paymentOf(row.id)).status).toBe('succeeded');
    expect(await historyOf(me.id)).toHaveLength(1);
  });

  it('the query is never trusted: a forged Status=OK stays unpaid, a real payment with NOK is granted', async () => {
    const forger = await signedUp('forged');
    const forged = await purchase(forger);
    zarinpal.fail(forged.session.providerRef);
    const res = await callback(`?Authority=${forged.session.providerRef}&Status=OK`).expect(303);
    expect(outcome(res)).toBe(`${WEB}/settings/billing?payment=failed`);
    expect(await paymentOf(forged.row.id)).toMatchObject({
      status: 'declined',
      failureCode: 'payment_failed',
    });
    expect(await planOf(forger)).toBe('free');
    expect(await historyOf(forger.id)).toHaveLength(0);

    const payer = await signedUp('nok');
    const paid = await purchase(payer);
    zarinpal.pay(paid.session.providerRef);
    const ok = await callback(`?Authority=${paid.session.providerRef}&Status=NOK`).expect(303);
    expect(outcome(ok)).toBe(`${WEB}/settings/billing?payment=succeeded`);
    expect(await planOf(payer)).toBe('pro');
  });

  it('a payer still at the bank is pending; unknown or malformed authorities change nothing', async () => {
    const me = await signedUp('pending');
    const { session, row } = await purchase(me);
    const res = await callback(`?Authority=${session.providerRef}&Status=OK`).expect(303);
    expect(outcome(res)).toBe(`${WEB}/settings/billing?payment=pending`);
    expect(await paymentOf(row.id)).toMatchObject({ status: 'pending', checkAttempts: 0 });

    const before = zarinpal.calls.length;
    for (const query of [
      `?Authority=S${'9'.repeat(35)}&Status=OK`,
      '?Authority=../../etc&Status=OK',
      '?Status=OK',
      `?Authority=${session.providerRef}&Authority=x&Status=OK`,
    ]) {
      const r = await callback(query).expect(303);
      expect(outcome(r)).toBe(`${WEB}/settings/billing?payment=failed`);
    }
    expect(zarinpal.calls.length).toBe(before);
    expect(await planOf(me)).toBe('free');
  });

  it('an amount mismatch is dead-lettered and never granted (callback and reconciliation)', async () => {
    const me = await signedUp('mismatch');
    // Our row says 3,000,001 rials; Zarinpal holds a 3,000,000 payment.
    const { session, row } = await purchase(me, { rowAmount: PRICE + 1 });
    zarinpal.pay(session.providerRef);
    const res = await callback(`?Authority=${session.providerRef}&Status=OK`).expect(303);
    expect(outcome(res)).toBe(`${WEB}/settings/billing?payment=failed`);
    const payment = await paymentOf(row.id);
    expect(payment).toMatchObject({
      status: 'pending',
      failureCode: 'amount_mismatch',
      nextCheckAt: null,
      checkAttempts: 10,
    });
    // Zarinpal never captured it (verify with the wrong amount is refused: -50).
    expect(zarinpal.payments.get(session.providerRef)!.status).toBe('PAID');
    expect(await planOf(me)).toBe('free');
    // Neither a later return nor the reconciliation retries it.
    const calls = verifyCalls(session.providerRef).length;
    await callback(`?Authority=${session.providerRef}&Status=OK`).expect(303);
    await reconciler.reconcile(new Date(Date.now() + 2 * HOUR));
    expect(verifyCalls(session.providerRef)).toHaveLength(calls);
    expect(await planOf(me)).toBe('free');
  });

  it('a Zarinpal outage leaves the payment pending; the reconciliation later verifies and grants', async () => {
    const me = await signedUp('outage');
    const old = new Date(Date.now() - 20 * 60_000);
    const { session, row } = await purchase(me, { createdAt: old });
    zarinpal.pay(session.providerRef);
    zarinpal.fault('timeout');
    const res = await callback(`?Authority=${session.providerRef}&Status=OK`).expect(303);
    expect(outcome(res)).toBe(`${WEB}/settings/billing?payment=pending`);
    expect(await paymentOf(row.id)).toMatchObject({ status: 'pending', checkAttempts: 0 });

    // Still down at the first reconciliation: a check is counted, with backoff.
    let counts = await reconciler.reconcile(new Date());
    expect(counts.paymentsChecked).toBeGreaterThanOrEqual(1);
    expect(await paymentOf(row.id)).toMatchObject({
      status: 'pending',
      checkAttempts: 1,
      failureCode: 'payment_provider_unavailable',
    });

    // Back up: the reconciliation's verify (with our amount) settles and grants.
    zarinpal.fault(null);
    counts = await reconciler.reconcile(new Date(Date.now() + HOUR));
    expect(counts.paymentsSettled).toBeGreaterThanOrEqual(1);
    expect(await paymentOf(row.id)).toMatchObject({ status: 'succeeded', checkAttempts: 2 });
    // Settled "an hour from now": the subscription is active from then on.
    const sub = await db.userPlanAssignment.findFirst({
      where: { userId: me.id },
      orderBy: { startsAt: 'desc' },
    });
    expect(sub).toMatchObject({ status: 'active' });
    expect((await historyOf(me.id)).map((h) => h.eventKey)).toEqual([
      `pay:zarinpal:${session.providerRef}:verify.succeeded`,
    ]);
    // The payer's late return is a no-op.
    const late = await callback(`?Authority=${session.providerRef}&Status=OK`).expect(303);
    expect(outcome(late)).toBe(`${WEB}/settings/billing?payment=succeeded`);
    expect(await historyOf(me.id)).toHaveLength(1);
  });

  it('a payer who never returns is settled by the reconciliation alone (Zarinpal has no webhooks)', async () => {
    const me = await signedUp('no-return');
    const { session, row } = await purchase(me, { createdAt: new Date(Date.now() - 20 * 60_000) });
    zarinpal.pay(session.providerRef);
    await reconciler.reconcile(new Date());
    expect((await paymentOf(row.id)).status).toBe('succeeded');
    expect(await planOf(me)).toBe('pro');
  });

  it('zarinpal has no webhook route; unknown callback providers are 404', async () => {
    const webhook = await http()
      .post('/api/v1/billing/webhooks/zarinpal')
      .set('X-Forwarded-For', freshIp())
      .set('Content-Type', 'application/json')
      .send('{}')
      .expect(404);
    expect(webhook.body.error.code).toBe('NOT_FOUND');
    for (const provider of ['fake', 'stripe', 'none', 'ZARINPAL', 'x'.repeat(40)]) {
      const res = await http()
        .get(`/api/v1/billing/callback/${provider}?Authority=S123456789`)
        .set('X-Forwarded-For', freshIp())
        .expect(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
  });
});
