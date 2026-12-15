import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { AccountPlan } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it, vi } from 'vitest';
import {
  createStripeTestMock,
  money,
  STRIPE_SIGNATURE_HEADER,
  type PaymentGateway,
  type PaymentRegistry,
  type WebhookRequest,
} from '@habit/payments';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type {
  PaymentRefundService as PaymentRefundServiceType,
  RefundRequest,
} from '../src/modules/billing/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P9-10 part 1, ADR-0101): refunds through the provider layer on a real
// PostgreSQL + Redis — `PaymentRefundService` holds the amount, calls Stripe with our idempotency
// key and records the provider's refund id; the final state, the payment's refunded amount and
// status and the lifecycle `refund` come only from signed `refund.*` / `charge.refunded` webhooks.
// Stripe's HTTP layer is the in-memory test mock (`globalThis.fetch` stubbed for api.stripe.com
// only): no network. Keys are assembled at run time (no secret-shaped literals).
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const KEY = ['sk', 'test', 'RefundIntegrationKeyNotReal'].join('_');
const WHSEC = ['whsec', 'RefundIntegrationSigningSecretAbc'].join('_');
const PRICE_ID = 'price_RefundIntegrationMonthly';
const PRICE = 499; // USD cents
const DAY = 86_400_000;
const ADMIN = `admin:${randomUUID()}`;

describe('Refunds: provider refund → signed refund webhooks → payment and plan (HTTP mocked)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let gateway: PaymentGateway;
  let refunds: PaymentRefundServiceType;
  let billing: typeof import('../src/modules/billing/index.js');
  const stripe = createStripeTestMock({
    secretKey: KEY,
    prices: { [PRICE_ID]: { amount: PRICE, interval: 'month' } },
    passthrough: globalThis.fetch,
  });
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `refund.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'en', timezone: 'Asia/Tehran' })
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

  const post = (req: WebhookRequest) => {
    const r = http()
      .post('/api/v1/billing/webhooks/stripe')
      .set('X-Forwarded-For', freshIp())
      .set('Content-Type', 'application/json');
    const sig = req.headers[STRIPE_SIGNATURE_HEADER];
    if (sig !== undefined) r.set('Stripe-Signature', sig);
    return r.send(req.rawBody);
  };
  const deliver = (event: Record<string, unknown>) =>
    post(stripe.deliver(event, { secret: WHSEC }));

  /** A paid Stripe subscription (initial payment settled by its signed checkout event) → pro. */
  async function paidSubscription(who: Signed) {
    const key = `checkout-${randomUUID()}`;
    const sub = await gateway.createSubscription({
      idempotencyKey: key,
      amount: money(PRICE, 'USD'),
      interval: 'month',
      reference: `sub-${randomUUID()}`,
      returnUrl: 'http://127.0.0.1:4000/api/v1/billing/callback/stripe',
    });
    const row = await db.payment.create({
      data: {
        userId: who.id,
        provider: 'stripe',
        providerRef: sub.providerRef,
        purpose: 'initial',
        planKey: 'pro',
        amountMinor: BigInt(PRICE),
        currency: 'USD',
        billingInterval: 'month',
        idempotencyKey: key,
        periodEndsAt: new Date(Date.now() + 30 * DAY),
      },
    });
    stripe.complete(sub.providerRef);
    await deliver(stripe.event('checkout.session.completed', sub.providerRef)).expect(200);
    return { sessionId: sub.providerRef, paymentId: row.id };
  }

  const ask = (paymentId: string, extra: Partial<RefundRequest> = {}) =>
    refunds.requestRefund({
      paymentId,
      reason: 'requested_by_customer',
      requestKey: randomUUID(),
      requestedBy: ADMIN,
      ...extra,
    });
  const refusal = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof billing.RefundRefused) return error.reason;
      if (error instanceof billing.RefundProviderUnavailable) return 'unavailable';
      throw error;
    }
    return 'accepted';
  };
  const paymentOf = (id: string) => db.payment.findUniqueOrThrow({ where: { id } });
  const refundOf = (id: string) => db.paymentRefund.findUniqueOrThrow({ where: { id } });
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
  const historyOf = async (userId: string) =>
    (
      await db.subscriptionEvent.findMany({ where: { userId }, orderBy: { occurredAt: 'asc' } })
    ).map((h) => h.event);
  const webhookRow = (eventId: string) =>
    db.paymentWebhookEvent.findUniqueOrThrow({
      where: { provider_providerEventId: { provider: 'stripe', providerEventId: eventId } },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}refunds`;
    process.env.TRUST_PROXY = '1';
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
    gateway = app.get<PaymentRegistry>(billing.PAYMENT_REGISTRY).forCurrency('USD');
    refunds = app.get(billing.PaymentRefundService);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  beforeEach(() => {
    stripe.fault(null);
    stripe.refundCreateStatus('succeeded');
  });

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    vi.unstubAllGlobals();
    for (const name of [
      'TRUST_PROXY',
      'PAYMENTS_PROVIDER_USD',
      'PAYMENTS_STRIPE_SECRET_KEY',
      'PAYMENTS_STRIPE_WEBHOOK_SECRET',
      'PAYMENTS_STRIPE_PRICE_PRO_MONTHLY',
    ]) {
      delete process.env[name];
    }
  });

  it('Stripe declares full and partial refunds', () => {
    expect(gateway.supports('refund_full')).toBe(true);
    expect(gateway.supports('refund_partial')).toBe(true);
  });

  it('partial then the rest: held, sent with our key, settled only by webhooks; full refund withdraws the plan once', async () => {
    const me = await signedUp('happy');
    const { paymentId, sessionId } = await paidSubscription(me);
    expect(await planOf(me)).toBe('pro');

    // 1. A partial refund: accepted by Stripe, still pending for us; nothing moved on the payment.
    const requestKey = randomUUID();
    const first = await ask(paymentId, { amountMinor: 199, requestKey });
    expect(first.replayed).toBe(false);
    expect(first.refund).toMatchObject({
      paymentId,
      userId: me.id,
      provider: 'stripe',
      amountMinor: 199,
      currency: 'USD',
      status: 'pending',
      origin: 'api',
      requestedBy: ADMIN,
      reason: 'requested_by_customer',
    });
    expect(first.refund.providerRefundRef).toMatch(/^re_/);
    const call = stripe.calls.findLast((c) => c.path === '/v1/refunds')!;
    expect(call.headers['idempotency-key']).toBe(`habit-refund:refund:${requestKey}`);
    expect(call.body).toMatchObject({
      amount: '199',
      metadata: { habit_refund_key: `refund:${requestKey}` },
    });
    expect(await paymentOf(paymentId)).toMatchObject({ status: 'succeeded', refundedMinor: 0n });

    // A replay (same key) answers the same refund; another amount with that key is refused.
    const again = await ask(paymentId, { amountMinor: 199, requestKey });
    expect(again).toMatchObject({ replayed: true, refund: { id: first.refund.id } });
    expect(await refusal(ask(paymentId, { amountMinor: 50, requestKey }))).toBe(
      'request_key_reused',
    );
    expect(stripe.refunds.size).toBeGreaterThanOrEqual(1);
    expect(await db.paymentRefund.count({ where: { paymentId } })).toBe(1);

    // 2. The signed refund.created (succeeded) settles it: partially refunded, plan kept.
    const created = stripe.refundObjectEvent('refund.created', first.refund.providerRefundRef!);
    await deliver(created).expect(200);
    expect(await refundOf(first.refund.id)).toMatchObject({ status: 'succeeded' });
    expect((await refundOf(first.refund.id)).settledAt).not.toBeNull();
    expect(await paymentOf(paymentId)).toMatchObject({
      status: 'partially_refunded',
      refundedMinor: 199n,
    });
    expect(await planOf(me)).toBe('pro');
    expect(await historyOf(me.id)).toEqual(['activate']);
    await deliver(created).expect(200); // the same delivery again: a duplicate

    // 3. The rest (no amount = everything still refundable).
    const rest = await ask(paymentId, { reason: 'duplicate' });
    expect(rest.refund).toMatchObject({ amountMinor: 300, status: 'pending', reason: 'duplicate' });
    expect(await refusal(ask(paymentId, { amountMinor: 1 }))).toBe('exceeds_refundable');
    await deliver(
      stripe.refundObjectEvent('refund.updated', rest.refund.providerRefundRef!),
    ).expect(200);
    expect(await paymentOf(paymentId)).toMatchObject({ status: 'refunded', refundedMinor: 499n });
    expect(await planOf(me)).toBe('free');
    expect(await historyOf(me.id)).toEqual(['activate', 'refund']);

    // Stripe's charge.refunded (full) for the same charge: already applied, nothing twice.
    const charge = stripe.chargeRefundedEvent(sessionId);
    await deliver(charge).expect(200);
    expect(await webhookRow(charge.id as string)).toMatchObject({
      status: 'ignored',
      errorCode: 'stale_status',
    });
    expect(await historyOf(me.id)).toEqual(['activate', 'refund']);
    expect(await refusal(ask(paymentId))).toBe('not_refundable');
  });

  it('a full charge.refunded first, then the refund events: one lifecycle refund, amounts kept', async () => {
    const me = await signedUp('charge-first');
    const { paymentId, sessionId } = await paidSubscription(me);
    const r = await ask(paymentId);
    expect(r.refund).toMatchObject({ amountMinor: PRICE, status: 'pending' });
    await deliver(stripe.chargeRefundedEvent(sessionId)).expect(200);
    expect(await paymentOf(paymentId)).toMatchObject({ status: 'refunded', refundedMinor: 499n });
    const late = stripe.refundObjectEvent('refund.updated', r.refund.providerRefundRef!);
    await deliver(late).expect(200);
    expect(await refundOf(r.refund.id)).toMatchObject({ status: 'succeeded' });
    expect(await paymentOf(paymentId)).toMatchObject({ status: 'refunded', refundedMinor: 499n });
    expect(await historyOf(me.id)).toEqual(['activate', 'refund']);
  });

  it('refuses what cannot be refunded; never more than the payment, even in parallel', async () => {
    const me = await signedUp('limits');
    const { paymentId } = await paidSubscription(me);
    expect(await refusal(ask(paymentId, { amountMinor: PRICE + 1 }))).toBe('exceeds_refundable');
    expect(await refusal(ask(paymentId, { amountMinor: 0 }))).toBe('invalid_amount');
    expect(await refusal(ask(paymentId, { amountMinor: 1.5 }))).toBe('invalid_amount');
    expect(await refusal(ask(randomUUID()))).toBe('payment_not_found');
    expect(await refusal(ask(paymentId, { requestKey: 'not-a-uuid' }))).toBe('invalid_request');
    expect(await refusal(ask(paymentId, { requestedBy: 'someone' }))).toBe('invalid_request');
    expect(await refusal(ask(paymentId, { reason: 'because' as RefundRequest['reason'] }))).toBe(
      'invalid_request',
    );

    // Eight parallel requests of 200 on a 499 payment: at most two are accepted.
    const outcomes = await Promise.all(
      Array.from({ length: 8 }, () => refusal(ask(paymentId, { amountMinor: 200 }))),
    );
    expect(outcomes.filter((o) => o === 'accepted')).toHaveLength(2);
    expect(outcomes.filter((o) => o === 'exceeds_refundable')).toHaveLength(6);
    const held = await db.paymentRefund.aggregate({
      where: { paymentId, status: { in: ['requested', 'pending', 'succeeded'] } },
      _sum: { amountMinor: true },
    });
    expect(held._sum.amountMinor).toBe(400n);

    // An unsettled payment and a provider without refunds (Zarinpal has no refund API).
    const pending = await db.payment.create({
      data: {
        userId: me.id,
        provider: 'stripe',
        providerRef: `cs_test_${randomUUID().replace(/-/g, '')}`,
        purpose: 'initial',
        amountMinor: BigInt(PRICE),
        currency: 'USD',
        idempotencyKey: `pending-${randomUUID()}`,
      },
    });
    expect(await refusal(ask(pending.id))).toBe('not_refundable');
    const irr = await db.payment.create({
      data: {
        userId: me.id,
        provider: 'zarinpal',
        providerRef: `A${randomUUID().replace(/-/g, '')}`,
        purpose: 'initial',
        amountMinor: 1_990_000n,
        currency: 'IRR',
        status: 'succeeded',
        idempotencyKey: `irr-${randomUUID()}`,
      },
    });
    expect(await refusal(ask(irr.id))).toBe('provider_not_supported');
    expect(
      await db.paymentRefund.count({ where: { paymentId: { in: [pending.id, irr.id] } } }),
    ).toBe(0);
  });

  it('an outage keeps the amount held; the retry re-sends the same key; a webhook may arrive first', async () => {
    const me = await signedUp('outage');
    const { paymentId, sessionId } = await paidSubscription(me);
    const requestKey = randomUUID();
    stripe.fault('network');
    expect(await refusal(ask(paymentId, { amountMinor: 250, requestKey }))).toBe('unavailable');
    stripe.fault(null);
    const row = await db.paymentRefund.findFirstOrThrow({ where: { paymentId } });
    expect(row).toMatchObject({ status: 'requested', providerRefundRef: null, amountMinor: 250n });
    // While requested, the 250 is held.
    expect(await refusal(ask(paymentId, { amountMinor: 250 }))).toBe('exceeds_refundable');

    // Stripe did take the refund (as if only its answer was lost) and its webhook comes first:
    // matched by our key in metadata.
    const made = await gateway.refund({
      idempotencyKey: `refund:${requestKey}`,
      providerRef: sessionId,
      amount: money(250, 'USD'),
      reason: 'requested_by_customer',
    });
    await deliver(stripe.refundObjectEvent('refund.created', made.refundRef)).expect(200);
    expect(await refundOf(row.id)).toMatchObject({
      status: 'succeeded',
      providerRefundRef: made.refundRef,
    });
    expect(await paymentOf(paymentId)).toMatchObject({
      status: 'partially_refunded',
      refundedMinor: 250n,
    });

    // The caller's retry: Stripe replays the same refund; the settled row is not moved back.
    const retry = await ask(paymentId, { amountMinor: 250, requestKey });
    expect(retry).toMatchObject({
      replayed: true,
      refund: { id: row.id, status: 'succeeded', providerRefundRef: made.refundRef },
    });
    expect([...stripe.refunds.values()].filter((r) => r.id === made.refundRef)).toHaveLength(1);
  });

  it('a provider refusal fails the refund and releases the hold; pending → canceled releases too', async () => {
    const me = await signedUp('refused');
    const { paymentId } = await paidSubscription(me);
    stripe.failNext('/v1/refunds', {
      status: 400,
      type: 'invalid_request_error',
      code: 'amount_too_large',
    });
    const requestKey = randomUUID();
    expect(await refusal(ask(paymentId, { amountMinor: 100, requestKey }))).toBe(
      'provider_refused',
    );
    expect(await db.paymentRefund.findFirstOrThrow({ where: { paymentId } })).toMatchObject({
      status: 'failed',
      failureCode: 'refund_exceeds_captured',
    });
    // The same key now answers the failed refund (no second provider call).
    const calls = stripe.calls.length;
    expect((await ask(paymentId, { amountMinor: 100, requestKey })).refund.status).toBe('failed');
    expect(stripe.calls.length).toBe(calls);

    stripe.refundCreateStatus('pending');
    const r = await ask(paymentId);
    expect(r.refund).toMatchObject({ amountMinor: PRICE, status: 'pending' });
    const still = stripe.refundObjectEvent('refund.updated', r.refund.providerRefundRef!);
    await deliver(still).expect(200);
    expect(await webhookRow(still.id as string)).toMatchObject({ status: 'ignored' });
    stripe.setRefundStatus(r.refund.providerRefundRef!, 'canceled');
    await deliver(stripe.refundObjectEvent('refund.updated', r.refund.providerRefundRef!)).expect(
      200,
    );
    expect(await refundOf(r.refund.id)).toMatchObject({
      status: 'canceled',
      failureCode: 'refund_canceled',
    });
    expect(await paymentOf(paymentId)).toMatchObject({ status: 'succeeded', refundedMinor: 0n });
    expect(await planOf(me)).toBe('pro');
    stripe.refundCreateStatus('succeeded');
    expect((await ask(paymentId)).refund.amountMinor).toBe(PRICE);
  });

  it('a Dashboard refund is recorded from its webhook; a later bank failure is flagged, not hidden', async () => {
    const me = await signedUp('dashboard');
    const { paymentId, sessionId } = await paidSubscription(me);
    const refundId = stripe.dashboardRefund(sessionId, 120);
    const created = stripe.refundObjectEvent('refund.created', refundId);
    await deliver(created).expect(200);
    const row = await db.paymentRefund.findFirstOrThrow({ where: { paymentId } });
    expect(row).toMatchObject({
      origin: 'provider',
      requestedBy: null,
      reason: null,
      providerRefundRef: refundId,
      amountMinor: 120n,
      status: 'succeeded',
      userId: me.id,
    });
    expect(await paymentOf(paymentId)).toMatchObject({
      status: 'partially_refunded',
      refundedMinor: 120n,
    });
    // Our own next refund sees the 120 as gone.
    expect(await refusal(ask(paymentId, { amountMinor: 380 }))).toBe('exceeds_refundable');

    stripe.setRefundStatus(refundId, 'failed');
    const failed = stripe.refundObjectEvent('refund.failed', refundId);
    await deliver(failed).expect(200);
    expect(await refundOf(row.id)).toMatchObject({
      status: 'failed',
      failureCode: 'refund_failed',
    });
    expect(await paymentOf(paymentId)).toMatchObject({
      status: 'partially_refunded',
      refundedMinor: 0n,
    });
    expect(await webhookRow(failed.id as string)).toMatchObject({
      status: 'processed',
      errorCode: 'refund_reversed',
    });
    // A stale "succeeded" view after the failure changes nothing.
    await deliver(created).expect(200); // duplicate delivery
    const stale = stripe.refundObjectEvent('refund.updated', refundId, {});
    (stale.data as { object: Record<string, unknown> }).object.status = 'succeeded';
    await deliver(stale).expect(200);
    expect(await webhookRow(stale.id as string)).toMatchObject({ status: 'ignored' });
    expect((await refundOf(row.id)).status).toBe('failed');
  });

  it('dead-letters a provider refund that would exceed the payment with what we hold', async () => {
    const me = await signedUp('exceeds');
    const { paymentId, sessionId } = await paidSubscription(me);
    stripe.fault('network');
    expect(await refusal(ask(paymentId, { amountMinor: 300 }))).toBe('unavailable');
    stripe.fault(null);
    // Stripe never saw our 300 (still held as requested); a Dashboard refund of 300 follows.
    const outside = stripe.dashboardRefund(sessionId, 300);
    const ev = stripe.refundObjectEvent('refund.created', outside);
    await deliver(ev).expect(200);
    expect(await webhookRow(ev.id as string)).toMatchObject({
      status: 'dead',
      errorCode: 'refund_exceeds_payment',
    });
    expect(await paymentOf(paymentId)).toMatchObject({ status: 'succeeded', refundedMinor: 0n });
  });

  it('dead-letters a refund whose amount disagrees; retries an unknown payment', async () => {
    const me = await signedUp('mismatch');
    const { paymentId } = await paidSubscription(me);
    const r = await ask(paymentId, { amountMinor: 100 });
    const wrong = stripe.refundObjectEvent('refund.updated', r.refund.providerRefundRef!);
    (wrong.data as { object: Record<string, unknown> }).object.amount = 150;
    await deliver(wrong).expect(200);
    expect(await webhookRow(wrong.id as string)).toMatchObject({
      status: 'dead',
      errorCode: 'amount_mismatch',
    });
    expect(await refundOf(r.refund.id)).toMatchObject({ status: 'pending' });

    const stranger = stripe.refundObjectEvent('refund.updated', r.refund.providerRefundRef!);
    const object = (stranger.data as { object: Record<string, unknown> }).object;
    object.id = 're_StrangerRefundNotOurs';
    object.payment_intent = 'pi_StrangerIntentNotOurs';
    object.metadata = {};
    await deliver(stranger).expect(200);
    expect(await webhookRow(stranger.id as string)).toMatchObject({
      status: 'failed',
      errorCode: 'unknown_reference',
    });
  });

  it('the database refuses over-refunds, money edits and backward statuses', async () => {
    const me = await signedUp('guards');
    const { paymentId } = await paidSubscription(me);
    const insert = (amount: number, status = 'succeeded', currency = 'USD') =>
      db.$executeRaw`
        INSERT INTO payment_refunds (id, payment_id, user_id, provider, amount_minor, currency,
          status, origin, idempotency_key, created_at, updated_at)
        VALUES (gen_random_uuid(), ${paymentId}::uuid, ${me.id}::uuid, 'stripe', ${amount},
          ${currency}, ${status}, 'provider', ${`guard-${randomUUID()}`}, now(), now())`;
    await insert(400);
    await expect(insert(100)).rejects.toThrow(/payment_refunds_within_payment/);
    await insert(100, 'failed'); // a failed refund holds nothing
    await expect(insert(1, 'succeeded', 'IRR')).rejects.toThrow(/payment_refunds_matches_payment/);
    const row = await db.paymentRefund.findFirstOrThrow({
      where: { paymentId, status: 'succeeded' },
    });
    await expect(
      db.$executeRaw`UPDATE payment_refunds SET amount_minor = 1 WHERE id = ${row.id}::uuid`,
    ).rejects.toThrow(/payment_refunds_immutable/);
    await expect(
      db.$executeRaw`UPDATE payment_refunds SET status = 'pending' WHERE id = ${row.id}::uuid`,
    ).rejects.toThrow(/payment_refunds_status_forward/);
    await expect(
      db.$executeRaw`
        INSERT INTO payment_refunds (id, payment_id, user_id, provider, amount_minor, currency,
          status, origin, idempotency_key, created_at, updated_at)
        VALUES (gen_random_uuid(), ${paymentId}::uuid, ${me.id}::uuid, 'stripe', 1, 'USD',
          'pending', 'api', ${`guard-${randomUUID()}`}, now(), now())`,
    ).rejects.toThrow(/payment_refunds_origin_requester_check/);
  });

  it('exports the user’s refunds without keys; deleting the user removes them', async () => {
    const me = await signedUp('export');
    const { paymentId } = await paidSubscription(me);
    const r = await ask(paymentId, { amountMinor: 99 });
    const doc = (
      await http()
        .post('/api/v1/account/export')
        .set('Cookie', me.cookie)
        .set('Origin', ORIGIN)
        .set('X-CSRF-Token', me.csrf)
        .send()
        .expect(200)
    ).body as { sections: { billing: Record<string, unknown[]> } };
    expect(doc.sections.billing.paymentRefunds).toEqual([
      expect.objectContaining({
        id: r.refund.id,
        paymentId,
        amountMinor: 99,
        currency: 'USD',
        status: 'pending',
        origin: 'api',
      }),
    ]);
    const text = JSON.stringify(doc);
    expect(text).not.toContain('refund:');
    expect(text).not.toContain(ADMIN);
    expect(text).not.toContain(KEY);
    await db.user.delete({ where: { id: me.id } });
    expect(await db.paymentRefund.count({ where: { userId: me.id } })).toBe(0);
  });
});
