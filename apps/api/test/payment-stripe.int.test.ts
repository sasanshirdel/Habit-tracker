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
import type { PaymentsReconcileService as PaymentsReconcileServiceType } from '../src/modules/billing/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P9-06, ADR-0080): the Stripe adapter end to end on a real PostgreSQL +
// Redis — sandbox subscribe → signed `checkout.session.completed` / `invoice.paid` → pro granted →
// renewal (`invoice.paid`, subscription_cycle) → cancel (`customer.subscription.updated`) → end
// (`customer.subscription.deleted`) → expired — plus replay, out-of-order, bad-signature, failed
// renewal / recovery, amount mismatch, refund and the return callback. Stripe's HTTP layer is
// the in-memory test mock: `globalThis.fetch` is stubbed for `api.stripe.com` only, so CI never
// opens a connection to Stripe. Keys are assembled at run time (no secret-shaped literals).
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const WEB = 'http://127.0.0.1:3100';
const KEY = ['sk', 'test', 'IntegrationKeyNotARealSecret'].join('_');
const WHSEC = ['whsec', 'IntegrationSigningSecretNewAbc'].join('_');
const WHSEC_OLD = ['whsec', 'IntegrationSigningSecretOldXyz'].join('_');
const PRICE_ID = 'price_IntegrationProMonthly';
const PRICE = 499; // USD cents
const DAY = 86_400_000;
const HOUR = 3_600_000;

describe('Stripe adapter: subscribe → webhooks → pro → renew → cancel → expired (HTTP mocked)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let gateway: PaymentGateway;
  let reconciler: PaymentsReconcileServiceType;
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
    const email = `stripe.${label}.${Date.now()}.${++seq}@example.test`;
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

  /** A Stripe subscription checkout plus our `payments` row for it (what P9-08 will write). */
  async function subscribe(who: Signed) {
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
    return { sessionId: sub.providerRef, row };
  }

  /** The payer completes Checkout; returns Stripe's subscription / invoice ids. */
  function pay(sessionId: string) {
    stripe.complete(sessionId);
    const session = stripe.sessions.get(sessionId)!;
    return { subId: session.subscription as string, invoiceId: session.invoice as string };
  }

  const post = (req: WebhookRequest, provider = 'stripe') => {
    const r = http()
      .post(`/api/v1/billing/webhooks/${provider}`)
      .set('X-Forwarded-For', freshIp())
      .set('Content-Type', 'application/json');
    const sig = req.headers[STRIPE_SIGNATURE_HEADER];
    if (sig !== undefined) r.set('Stripe-Signature', sig);
    return r.send(req.rawBody);
  };
  const deliver = (
    event: Record<string, unknown>,
    opts: { secret?: string; timestamp?: number; tamper?: boolean } = {},
  ) => post(stripe.deliver(event, { secret: opts.secret ?? WHSEC, ...opts }));
  const event = (type: string, id: string, opts: Parameters<typeof stripe.event>[2] = {}) =>
    stripe.event(type, id, opts);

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
  const assignmentOf = (userId: string) =>
    db.userPlanAssignment.findFirstOrThrow({ where: { userId }, orderBy: { createdAt: 'desc' } });
  const webhookRow = (eventId: string) =>
    db.paymentWebhookEvent.findUniqueOrThrow({
      where: { provider_providerEventId: { provider: 'stripe', providerEventId: eventId } },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}stripe`;
    process.env.TRUST_PROXY = '1';
    process.env.WEB_APP_URL = WEB;
    process.env.PAYMENTS_PROVIDER_USD = 'stripe';
    process.env.PAYMENTS_STRIPE_SECRET_KEY = KEY;
    process.env.PAYMENTS_STRIPE_WEBHOOK_SECRET = `${WHSEC},${WHSEC_OLD}`;
    process.env.PAYMENTS_STRIPE_PRICE_PRO_MONTHLY = PRICE_ID;
    vi.stubGlobal('fetch', stripe.fetch);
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
    gateway = registry.forCurrency('USD');
    reconciler = new billing.PaymentsReconcileService(
      app.get(PrismaService),
      app.get(billing.PaymentWebhookService),
      app.get(billing.SubscriptionLifecycleService),
      registry,
    );
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  beforeEach(() => stripe.fault(null));

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    vi.unstubAllGlobals();
    for (const name of [
      'TRUST_PROXY',
      'WEB_APP_URL',
      'PAYMENTS_PROVIDER_USD',
      'PAYMENTS_STRIPE_SECRET_KEY',
      'PAYMENTS_STRIPE_WEBHOOK_SECRET',
      'PAYMENTS_STRIPE_PRICE_PRO_MONTHLY',
    ]) {
      delete process.env[name];
    }
  });

  it('routes USD to Stripe (test mode) and IRR nowhere; the webhook route exists for stripe only', async () => {
    expect(gateway.id).toBe('stripe');
    for (const cap of ['webhooks', 'recurring', 'redirect_verify', 'customer_portal'] as const) {
      expect(gateway.supports(cap)).toBe(true);
    }
    expect(gateway.supports({ currency: 'IRR' })).toBe(false);
    await post({ rawBody: '{}', headers: {} }, 'zarinpal').expect(404);
    await post({ rawBody: '{}', headers: {} }, 'fake').expect(404);
  });

  it('subscribe → checkout.session.completed → pro; invoice.paid renews; cancel; deleted → expired', async () => {
    const me = await signedUp('happy');
    expect(await planOf(me)).toBe('free');
    const { sessionId, row } = await subscribe(me);
    const { subId, invoiceId } = pay(sessionId);

    // 1. Checkout completed (signed exactly like Stripe) → activate.
    const completed = event('checkout.session.completed', sessionId);
    await deliver(completed).expect(200, { received: true });
    expect(await planOf(me)).toBe('pro');
    expect((await db.payment.findUniqueOrThrow({ where: { id: row.id } })).status).toBe(
      'succeeded',
    );
    const mapping = await db.paymentSubscription.findUniqueOrThrow({
      where: { provider_subscriptionRef: { provider: 'stripe', subscriptionRef: subId } },
    });
    expect(mapping).toMatchObject({
      userId: me.id,
      initialPaymentId: row.id,
      planKey: 'pro',
      status: 'active',
      currency: 'USD',
    });
    expect(mapping.customerRef).toMatch(/^cus_/);
    expect(await db.paymentRefAlias.count({ where: { paymentId: row.id, ref: invoiceId } })).toBe(
      1,
    );

    // 2. The first invoice's invoice.paid is the same payment: recorded, changes nothing.
    const firstPaid = event('invoice.paid', invoiceId);
    await deliver(firstPaid).expect(200);
    expect(await webhookRow(firstPaid.id as string)).toMatchObject({
      status: 'ignored',
      errorCode: 'stale_status',
    });

    // 3. Renewal: invoice.paid (subscription_cycle) → a renewal payment row → renew.
    const before = (await assignmentOf(me.id)).endsAt!;
    const renewalId = stripe.renew(subId);
    const renewed = event('invoice.paid', renewalId);
    await deliver(renewed).expect(200);
    const renewal = await db.payment.findUniqueOrThrow({
      where: { provider_providerRef: { provider: 'stripe', providerRef: renewalId } },
    });
    expect(renewal).toMatchObject({
      userId: me.id,
      purpose: 'renewal',
      status: 'succeeded',
      amountMinor: BigInt(PRICE),
      // P10-06: copied from the subscription's initial payment.
      billingInterval: 'month',
    });
    const after = (await assignmentOf(me.id)).endsAt!;
    expect(after.getTime()).toBeGreaterThan(before.getTime());

    // Replay of the very same delivery: a duplicate, nothing applied twice.
    await deliver(renewed).expect(200);
    expect(await historyOf(me.id)).toEqual(['activate', 'renew']);

    // 4. Cancel at period end (portal / our cancel call) → canceled, still pro until the end.
    stripe.setCancelAtPeriodEnd(subId, true);
    await deliver(
      event('customer.subscription.updated', subId, {
        previousAttributes: { cancel_at_period_end: false },
      }),
    ).expect(200);
    expect((await assignmentOf(me.id)).status).toBe('canceled');
    expect(await planOf(me)).toBe('pro');

    // 5. The subscription ends → expired → free.
    stripe.endSubscription(subId);
    await deliver(event('customer.subscription.deleted', subId)).expect(200);
    expect((await assignmentOf(me.id)).status).toBe('expired');
    expect(await planOf(me)).toBe('free');
    expect(await historyOf(me.id)).toEqual(['activate', 'renew', 'cancel', 'expire']);
    expect(
      (await db.paymentSubscription.findUniqueOrThrow({ where: { id: mapping.id } })).status,
    ).toBe('ended');

    // The user's export carries the subscription mapping (billing section), not the aliases.
    const doc = (
      await http()
        .post('/api/v1/account/export')
        .set('Cookie', me.cookie)
        .set('Origin', ORIGIN)
        .set('X-CSRF-Token', me.csrf)
        .send()
        .expect(200)
    ).body as { sections: { billing: Record<string, unknown[]> } };
    expect(doc.sections.billing.paymentSubscriptions).toEqual([
      expect.objectContaining({
        provider: 'stripe',
        subscriptionRef: subId,
        status: 'ended',
        plan: 'pro',
        amountMinor: PRICE,
        currency: 'USD',
      }),
    ]);
    expect(doc.sections.billing.payments).toHaveLength(2);
    expect(JSON.stringify(doc)).not.toContain(KEY);
  });

  it('a cancel undone in the portal resumes; a later cancel is a new event', async () => {
    const me = await signedUp('resume');
    const { sessionId } = await subscribe(me);
    const { subId } = pay(sessionId);
    await deliver(event('checkout.session.completed', sessionId)).expect(200);
    stripe.setCancelAtPeriodEnd(subId, true);
    await deliver(
      event('customer.subscription.updated', subId, {
        previousAttributes: { cancel_at_period_end: false },
      }),
    ).expect(200);
    stripe.setCancelAtPeriodEnd(subId, false);
    await deliver(
      event('customer.subscription.updated', subId, {
        previousAttributes: { cancel_at_period_end: true },
      }),
    ).expect(200);
    expect((await assignmentOf(me.id)).status).toBe('active');
    stripe.setCancelAtPeriodEnd(subId, true);
    await deliver(
      event('customer.subscription.updated', subId, {
        previousAttributes: { cancel_at_period_end: false },
      }),
    ).expect(200);
    expect(await historyOf(me.id)).toEqual(['activate', 'cancel', 'resume', 'cancel']);
  });

  it('out of order: invoice.paid before checkout.session.completed still activates exactly once', async () => {
    const me = await signedUp('ooo-first');
    const { sessionId } = await subscribe(me);
    const { invoiceId } = pay(sessionId);
    // invoice.paid (subscription_create) first: tied to our payment by the key in the metadata.
    await deliver(event('invoice.paid', invoiceId)).expect(200);
    expect(await planOf(me)).toBe('pro');
    const late = event('checkout.session.completed', sessionId);
    await deliver(late).expect(200);
    expect(await webhookRow(late.id as string)).toMatchObject({
      status: 'ignored',
      errorCode: 'stale_status',
    });
    expect(await historyOf(me.id)).toEqual(['activate']);
  });

  it('out of order: a renewal and an end before the activation are retried, then applied', async () => {
    const me = await signedUp('ooo-later');
    const { sessionId } = await subscribe(me);
    const { subId } = pay(sessionId);
    const renewalId = stripe.renew(subId);
    const nowS = Math.floor(Date.now() / 1000);
    const early = event('invoice.paid', renewalId, { created: nowS - 5 });
    // No mapping yet (the checkout event has not arrived): failed, retried later.
    await deliver(early).expect(200);
    expect(await webhookRow(early.id as string)).toMatchObject({
      status: 'failed',
      errorCode: 'unknown_reference',
    });
    // An end before the activation: the key in the subscription metadata finds the user, but
    // there is no subscription yet → failed (retried), never dropped.
    stripe.endSubscription(subId);
    const endEarly = event('customer.subscription.deleted', subId, { created: nowS });
    await deliver(endEarly).expect(200);
    expect((await webhookRow(endEarly.id as string)).status).toBe('failed');

    await deliver(event('checkout.session.completed', sessionId)).expect(200);
    await reconciler.reconcile(new Date(Date.now() + HOUR));
    expect((await webhookRow(early.id as string)).status).toBe('processed');
    expect((await webhookRow(endEarly.id as string)).status).toBe('processed');
    expect(await historyOf(me.id)).toEqual(['activate', 'renew', 'expire']);
  });

  it('a stale subscription event (older than the newest applied) is ignored', async () => {
    const me = await signedUp('stale');
    const { sessionId } = await subscribe(me);
    const { subId } = pay(sessionId);
    await deliver(event('checkout.session.completed', sessionId)).expect(200);
    const nowS = Math.floor(Date.now() / 1000);
    stripe.setCancelAtPeriodEnd(subId, true);
    await deliver(
      event('customer.subscription.updated', subId, {
        created: nowS,
        previousAttributes: { cancel_at_period_end: false },
      }),
    ).expect(200);
    // An older "resume" delivered late must not undo the newer cancel.
    stripe.setCancelAtPeriodEnd(subId, false);
    const old = event('customer.subscription.updated', subId, {
      created: nowS - 60,
      previousAttributes: { cancel_at_period_end: true },
    });
    await deliver(old).expect(200);
    expect(await webhookRow(old.id as string)).toMatchObject({
      status: 'ignored',
      errorCode: 'stale_event',
    });
    expect((await assignmentOf(me.id)).status).toBe('canceled');
  });

  it('a failed renewal → past_due; Stripe retry succeeds → recovered (active)', async () => {
    const me = await signedUp('dunning');
    const { sessionId } = await subscribe(me);
    const { subId } = pay(sessionId);
    await deliver(event('checkout.session.completed', sessionId)).expect(200);
    const failedId = stripe.renew(subId, { fail: true });
    await deliver(event('invoice.payment_failed', failedId)).expect(200);
    expect((await assignmentOf(me.id)).status).toBe('past_due');
    stripe.payInvoice(failedId);
    await deliver(event('invoice.paid', failedId)).expect(200);
    expect((await assignmentOf(me.id)).status).toBe('active');
    expect(await historyOf(me.id)).toEqual(['activate', 'payment_failed', 'recover']);
    const payment = await db.payment.findUniqueOrThrow({
      where: { provider_providerRef: { provider: 'stripe', providerRef: failedId } },
    });
    expect(payment.status).toBe('succeeded');
  });

  it('a renewal for a different amount is dead-lettered and never renews', async () => {
    const me = await signedUp('mismatch');
    const { sessionId } = await subscribe(me);
    const { subId } = pay(sessionId);
    await deliver(event('checkout.session.completed', sessionId)).expect(200);
    const odd = stripe.renew(subId, { amount: PRICE + 100 });
    const ev = event('invoice.paid', odd);
    await deliver(ev).expect(200);
    expect(await webhookRow(ev.id as string)).toMatchObject({
      status: 'dead',
      errorCode: 'amount_mismatch',
    });
    expect(await db.payment.count({ where: { providerRef: odd } })).toBe(0);
    expect(await historyOf(me.id)).toEqual(['activate']);
  });

  it('bad signatures, old timestamps and unknown secrets are 401 and store nothing; rotation works', async () => {
    const me = await signedUp('sig');
    const { sessionId } = await subscribe(me);
    pay(sessionId);
    const completed = event('checkout.session.completed', sessionId);
    await deliver(completed, { tamper: true }).expect(401);
    await deliver(completed, { timestamp: Math.floor(Date.now() / 1000) - 600 }).expect(401);
    await deliver(completed, {
      secret: ['whsec', 'SomeoneElsesSigningSecretXyzw'].join('_'),
    }).expect(401);
    await post({ rawBody: JSON.stringify(completed), headers: {} }).expect(401);
    expect(
      await db.paymentWebhookEvent.count({ where: { providerEventId: completed.id as string } }),
    ).toBe(0);
    expect(await planOf(me)).toBe('free');
    // Signed with the previous endpoint secret during a rotation: accepted.
    await deliver(completed, { secret: WHSEC_OLD }).expect(200);
    expect(await planOf(me)).toBe('pro');
  });

  it('records other event types and partial refunds as ignored; a full refund withdraws the plan', async () => {
    const me = await signedUp('refund');
    const { sessionId } = await subscribe(me);
    const { subId } = pay(sessionId);
    await deliver(event('checkout.session.completed', sessionId)).expect(200);
    const other = event('customer.subscription.trial_will_end', subId);
    await deliver(other).expect(200);
    expect(await webhookRow(other.id as string)).toMatchObject({
      status: 'ignored',
      errorCode: 'unhandled_type',
      attempts: 0,
    });
    const partial = stripe.refundEvent(sessionId, { partial: true });
    await deliver(partial).expect(200);
    expect((await webhookRow(partial.id as string)).errorCode).toBe('partial_refund');
    expect(await planOf(me)).toBe('pro');
    // Full refund of the first invoice's charge: pi → invoice (one lookup) → our payment.
    await deliver(stripe.refundEvent(sessionId)).expect(200);
    expect((await assignmentOf(me.id)).status).toBe('refunded');
    expect(await historyOf(me.id)).toEqual(['activate', 'refund']);
    // The lookup failing (Stripe down) defers the delivery with 503 and stores nothing.
    stripe.fault('network');
    const deferred = stripe.refundEvent(sessionId);
    stripe.fault(null);
    stripe.failNext('/v1/invoice_payments', { status: 500, type: 'api_error' });
    await deliver(deferred).expect(503);
    expect(
      await db.paymentWebhookEvent.count({ where: { providerEventId: deferred.id as string } }),
    ).toBe(0);
  });

  it('return callback: session_id is only an identifier; the outcome is a server-side retrieve', async () => {
    const me = await signedUp('callback');
    const { sessionId } = await subscribe(me);
    const cb = (q: string) =>
      http().get(`/api/v1/billing/callback/stripe${q}`).set('X-Forwarded-For', freshIp());
    // Not paid yet: pending, nothing granted.
    expect((await cb(`?session_id=${sessionId}`).expect(303)).headers.location).toBe(
      `${WEB}/settings/billing?payment=pending`,
    );
    expect(await planOf(me)).toBe('free');
    await cb('?session_id=not-a-session').expect(303);
    pay(sessionId);
    expect((await cb(`?session_id=${sessionId}`).expect(303)).headers.location).toBe(
      `${WEB}/settings/billing?payment=succeeded`,
    );
    expect(await planOf(me)).toBe('pro');
    // The webhook that follows is stale news; still exactly one activation.
    await deliver(event('checkout.session.completed', sessionId)).expect(200);
    expect(await historyOf(me.id)).toEqual(['activate']);
    // Without the webhook, no subscription mapping exists yet: it comes with the webhook above.
    expect(await db.paymentSubscription.count({ where: { userId: me.id } })).toBe(1);
  });
});
