import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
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
  RefundsReconcileService as RefundsReconcileServiceType,
} from '../src/modules/billing/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P9-10 part 2, piece C, ADR-0103): the stuck-refund sweep
// (`billing.refunds-reconcile`) on a real PostgreSQL + Redis. Refunds are left stuck the two ways
// production can leave them — the create call's answer lost (row `requested`, no provider id) or
// the provider's webhook never arriving (row `pending`) — and the sweep looks them up at "Stripe"
// (the in-memory test mock; `globalThis.fetch` stubbed for api.stripe.com only: no network) and
// applies the answer through the signed-webhook code path. Time moves by passing `now` (rows are
// created at the real time; the sweep runs 31 minutes or 25 hours later). Keys are assembled at
// run time (no secret-shaped literals).
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const KEY = ['sk', 'test', 'RefundSweepIntegrationKeyNotReal'].join('_');
const WHSEC = ['whsec', 'RefundSweepIntegrationSigningSecret'].join('_');
const PRICE_ID = 'price_RefundSweepIntegrationMonthly';
const PRICE = 499; // USD cents
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ADMIN = `admin:${randomUUID()}`;
const later = (ms: number) => new Date(Date.now() + ms);

describe('Stuck-refund sweep: provider lookup → webhook-path settlement (HTTP mocked)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let gateway: PaymentGateway;
  let refunds: PaymentRefundServiceType;
  let sweep: RefundsReconcileServiceType;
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
    const email = `sweep.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'en', timezone: 'Asia/Tehran' })
      .expect(202);
    const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    return { id };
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

  /** A paid Stripe subscription (initial payment settled by its signed checkout event). */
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

  const ask = (paymentId: string, extra: Partial<RefundRequest> = {}, now?: Date) =>
    refunds.requestRefund(
      {
        paymentId,
        reason: 'requested_by_customer',
        requestKey: randomUUID(),
        requestedBy: ADMIN,
        ...extra,
      },
      now,
    );
  /** A refund whose provider answer never reached us: the row stays `requested`, no id. */
  async function lostAnswer(paymentId: string, amountMinor: number) {
    stripe.loseNextAnswer('/v1/refunds');
    await expect(ask(paymentId, { amountMinor })).rejects.toBeInstanceOf(
      billing.RefundProviderUnavailable,
    );
    const row = await db.paymentRefund.findFirstOrThrow({
      where: { paymentId, status: 'requested' },
    });
    expect(row.providerRefundRef).toBeNull();
    return row;
  }
  /** A refund request that never reached the provider at all (the network was down). */
  async function neverSent(paymentId: string, amountMinor: number) {
    stripe.fault('network');
    await expect(ask(paymentId, { amountMinor })).rejects.toBeInstanceOf(
      billing.RefundProviderUnavailable,
    );
    stripe.fault(null);
    return db.paymentRefund.findFirstOrThrow({ where: { paymentId, status: 'requested' } });
  }
  const paymentOf = (id: string) => db.payment.findUniqueOrThrow({ where: { id } });
  const refundOf = (id: string) => db.paymentRefund.findUniqueOrThrow({ where: { id } });
  const historyOf = async (userId: string) =>
    (
      await db.subscriptionEvent.findMany({ where: { userId }, orderBy: { occurredAt: 'asc' } })
    ).map((h) => h.event);
  const sweepEvents = (refundRef: string) =>
    db.paymentWebhookEvent.findMany({
      where: { provider: 'stripe', refundRef, providerEventId: { startsWith: 'habit-reconcile:' } },
    });
  const refundPosts = () =>
    stripe.calls.filter((c) => c.method === 'POST' && c.path === '/v1/refunds').length;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}refund-sweep`;
    process.env.TRUST_PROXY = '1';
    process.env.PAYMENTS_PROVIDER_USD = 'stripe';
    process.env.PAYMENTS_STRIPE_SECRET_KEY = KEY;
    process.env.PAYMENTS_STRIPE_WEBHOOK_SECRET = WHSEC;
    process.env.PAYMENTS_STRIPE_PRICE_PRO_MONTHLY = PRICE_ID;
    vi.stubGlobal('fetch', stripe.fetch);
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const { PrismaService } = await import('../src/database/index.js');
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
    const registry = app.get<PaymentRegistry>(billing.PAYMENT_REGISTRY);
    gateway = registry.forCurrency('USD');
    refunds = app.get(billing.PaymentRefundService);
    sweep = new billing.RefundsReconcileService(
      app.get(PrismaService),
      app.get(billing.PaymentWebhookService),
      registry,
    );
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  beforeEach(async () => {
    stripe.fault(null);
    stripe.refundCreateStatus('succeeded');
    // Files run one after another on one database: open refunds left by earlier files or cases
    // (made against another Stripe mock) are set aside, so each case's counts are its own.
    await db.$executeRaw`
      UPDATE payment_refunds SET review_required_at = now(), review_reason = 'test_isolation'
      WHERE status IN ('requested', 'pending') AND review_required_at IS NULL`;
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

  it('found succeeded (webhook never came): settled through the webhook path, once; the late webhook is stale', async () => {
    const me = await signedUp('found-succeeded');
    const { paymentId } = await paidSubscription(me);
    stripe.refundCreateStatus('pending');
    const r = await ask(paymentId, { amountMinor: 199 });
    expect(r.refund.status).toBe('pending');
    const ref = r.refund.providerRefundRef!;
    stripe.setRefundStatus(ref, 'succeeded');

    // Too young: left to the webhook.
    expect(await sweep.reconcile(later(10 * MINUTE))).toMatchObject({ checked: 0 });
    const posts = refundPosts();
    expect(await sweep.reconcile(later(31 * MINUTE))).toMatchObject({ checked: 1, settled: 1 });
    expect(refundPosts()).toBe(posts); // looked up, never re-sent
    expect(stripe.calls.at(-1)).toMatchObject({ method: 'GET', path: `/v1/refunds/${ref}` });
    expect(await refundOf(r.refund.id)).toMatchObject({
      status: 'succeeded',
      providerRefundRef: ref,
    });
    expect((await refundOf(r.refund.id)).settledAt).not.toBeNull();
    expect(await paymentOf(paymentId)).toMatchObject({
      status: 'partially_refunded',
      refundedMinor: 199n,
    });
    const events = await sweepEvents(ref);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: 'refund.updated',
      status: 'processed',
      refundStatus: 'succeeded',
      providerEventId: `habit-reconcile:${ref}:succeeded`,
    });
    expect(events[0]!.providerRef).toMatch(/^pi_/);

    // Settled: the next run does not look at it; the real webhook arriving late changes nothing.
    expect(await sweep.reconcile(later(50 * MINUTE))).toMatchObject({ checked: 0 });
    const late = stripe.refundObjectEvent('refund.updated', ref);
    await deliver(late).expect(200);
    const lateRow = await db.paymentWebhookEvent.findUniqueOrThrow({
      where: {
        provider_providerEventId: { provider: 'stripe', providerEventId: late.id as string },
      },
    });
    expect(lateRow).toMatchObject({ status: 'ignored', errorCode: 'stale_status' });
    expect(await paymentOf(paymentId)).toMatchObject({ refundedMinor: 199n });
    expect(await historyOf(me.id)).toEqual(['activate']);
  });

  it('found failed (answer lost): matched by our key, failed with its provider id, hold released', async () => {
    const me = await signedUp('found-failed');
    const { paymentId } = await paidSubscription(me);
    stripe.refundCreateStatus('pending');
    const row = await lostAnswer(paymentId, 300);
    const made = [...stripe.refunds.values()].find(
      (x) => (x.metadata as Record<string, string>).habit_refund_key === row.idempotencyKey,
    )!;
    stripe.setRefundStatus(made.id as string, 'failed');
    // Held while requested.
    await expect(ask(paymentId, { amountMinor: 300 })).rejects.toMatchObject({
      reason: 'exceeds_refundable',
    });

    expect(await sweep.reconcile(later(31 * MINUTE))).toMatchObject({ checked: 1, settled: 1 });
    const list = stripe.calls.findLast((c) => c.method === 'GET' && c.path === '/v1/refunds')!;
    expect(list.query.payment_intent).toMatch(/^pi_/);
    expect(await refundOf(row.id)).toMatchObject({
      status: 'failed',
      providerRefundRef: made.id,
      failureCode: 'refund_failed',
    });
    expect(await paymentOf(paymentId)).toMatchObject({ status: 'succeeded', refundedMinor: 0n });
    // Released: the whole payment is refundable again.
    stripe.refundCreateStatus('succeeded');
    expect((await ask(paymentId)).refund.amountMinor).toBe(PRICE);
  });

  it('still pending at Stripe: requested → pending with its id once; later runs add nothing', async () => {
    const me = await signedUp('still-pending');
    const { paymentId } = await paidSubscription(me);
    stripe.refundCreateStatus('pending');
    const row = await lostAnswer(paymentId, 120);

    expect(await sweep.reconcile(later(31 * MINUTE))).toMatchObject({ checked: 1, advanced: 1 });
    const pending = await refundOf(row.id);
    expect(pending).toMatchObject({ status: 'pending', settledAt: null });
    expect(pending.providerRefundRef).toMatch(/^re_/);
    expect(await sweep.reconcile(later(50 * MINUTE))).toMatchObject({ checked: 1, unchanged: 1 });
    expect(await sweep.reconcile(later(26 * HOUR))).toMatchObject({ checked: 1, unchanged: 1 });
    expect(await refundOf(row.id)).toMatchObject({ status: 'pending', reviewRequiredAt: null });
    expect(await sweepEvents(pending.providerRefundRef!)).toHaveLength(1);
    expect((await refundOf(row.id)).reconcileCheckedAt).not.toBeNull();
    expect(await paymentOf(paymentId)).toMatchObject({ status: 'succeeded', refundedMinor: 0n });
  });

  it('not found within 24 hours: left alone, still held; a retry after 23 hours is not re-sent', async () => {
    const me = await signedUp('not-found-young');
    const { paymentId } = await paidSubscription(me);
    const row = await neverSent(paymentId, 150);
    const posts = refundPosts();

    expect(await sweep.reconcile(later(2 * HOUR))).toMatchObject({ checked: 1, waiting: 1 });
    expect(await sweep.reconcile(later(23 * HOUR))).toMatchObject({ checked: 1, waiting: 1 });
    expect(await refundOf(row.id)).toMatchObject({
      status: 'requested',
      providerRefundRef: null,
      reviewRequiredAt: null,
      failureCode: null,
    });
    expect(refundPosts()).toBe(posts);
    await expect(ask(paymentId, { amountMinor: PRICE })).rejects.toMatchObject({
      reason: 'exceeds_refundable',
    });

    // Within the window the caller's retry re-sends the same key (ADR-0101) …
    const requestKey = row.idempotencyKey.slice('refund:'.length);
    // … but once Stripe may have forgotten the key, the retry answers the stored row unchanged.
    const retry = await ask(paymentId, { amountMinor: 150, requestKey }, later(23 * HOUR + MINUTE));
    expect(retry).toMatchObject({ replayed: true, refund: { id: row.id, status: 'requested' } });
    expect(refundPosts()).toBe(posts);
  });

  it('not found after 24 hours: failed only when certain; otherwise flagged for review and never re-sent', async () => {
    // Certain: every refund of the payment read, none ours, none that could be ours.
    const me = await signedUp('not-found-old');
    const { paymentId } = await paidSubscription(me);
    const certain = await neverSent(paymentId, 150);
    const posts = refundPosts();
    expect(await sweep.reconcile(later(25 * HOUR))).toMatchObject({ checked: 1, released: 1 });
    expect(await refundOf(certain.id)).toMatchObject({
      status: 'failed',
      failureCode: 'reconcile_not_found',
      reviewRequiredAt: null,
    });
    expect((await refundOf(certain.id)).settledAt).not.toBeNull();

    // Uncertain: a refund made elsewhere with the same amount that our ledger does not know.
    const uncertain = await neverSent(paymentId, 150);
    const { sessionId } = { sessionId: (await paymentOf(paymentId)).providerRef };
    stripe.dashboardRefund(sessionId, 150);
    expect(await sweep.reconcile(later(25 * HOUR + 30 * MINUTE))).toMatchObject({
      checked: 1,
      review: 1,
      released: 0,
    });
    const flagged = await refundOf(uncertain.id);
    expect(flagged).toMatchObject({ status: 'requested', reviewReason: 'not_found_uncertain' });
    expect(flagged.reviewRequiredAt).not.toBeNull();
    // Still held; flagged rows are not looked at again; nothing was ever re-sent.
    await expect(ask(paymentId, { amountMinor: PRICE })).rejects.toMatchObject({
      reason: 'exceeds_refundable',
    });
    expect(await sweep.reconcile(later(27 * HOUR))).toMatchObject({ checked: 0 });
    expect(refundPosts()).toBe(posts);
    // The database keeps review reason and timestamp together.
    await expect(
      db.$executeRaw`UPDATE payment_refunds SET review_reason = NULL WHERE id = ${uncertain.id}::uuid`,
    ).rejects.toThrow(/payment_refunds_review_check/);
  });

  it('a Stripe id that Stripe no longer knows is flagged after 24 hours, not failed', async () => {
    const me = await signedUp('not-found-by-id');
    const { paymentId } = await paidSubscription(me);
    stripe.refundCreateStatus('pending');
    const r = await ask(paymentId, { amountMinor: 100 });
    stripe.failNext(`/v1/refunds/${r.refund.providerRefundRef!}`, {
      status: 404,
      type: 'invalid_request_error',
      code: 'resource_missing',
    });
    expect(await sweep.reconcile(later(2 * HOUR))).toMatchObject({ checked: 1, waiting: 1 });
    stripe.failNext(`/v1/refunds/${r.refund.providerRefundRef!}`, {
      status: 404,
      type: 'invalid_request_error',
      code: 'resource_missing',
    });
    expect(await sweep.reconcile(later(25 * HOUR))).toMatchObject({ checked: 1, review: 1 });
    expect(await refundOf(r.refund.id)).toMatchObject({
      status: 'pending',
      reviewReason: 'not_found_by_id',
    });
  });

  it('a concurrent webhook and sweep settle a full refund exactly once (plan withdrawn once)', async () => {
    for (let round = 0; round < 3; round += 1) {
      const me = await signedUp(`race-${round}`);
      const { paymentId, sessionId } = await paidSubscription(me);
      stripe.refundCreateStatus('pending');
      const r = await ask(paymentId);
      expect(r.refund).toMatchObject({ amountMinor: PRICE, status: 'pending' });
      const ref = r.refund.providerRefundRef!;
      stripe.setRefundStatus(ref, 'succeeded');
      const webhook = stripe.refundObjectEvent('refund.updated', ref);
      const charge = stripe.chargeRefundedEvent(sessionId);
      const [counts] = await Promise.all([
        sweep.reconcile(later(31 * MINUTE)),
        deliver(webhook).expect(200),
        deliver(charge).expect(200),
      ]);
      expect(counts.checked).toBeLessThanOrEqual(1);
      expect(await refundOf(r.refund.id)).toMatchObject({ status: 'succeeded' });
      expect(await paymentOf(paymentId)).toMatchObject({
        status: 'refunded',
        refundedMinor: BigInt(PRICE),
      });
      expect(await historyOf(me.id)).toEqual(['activate', 'refund']);
      // Of the refund events (the webhook's and, if the sweep got there, its own), exactly one
      // moved the refund; any other was stale.
      const refundEvents = await db.paymentWebhookEvent.findMany({
        where: { provider: 'stripe', refundRef: ref, kind: 'refund.updated' },
      });
      expect(refundEvents.filter((e) => e.status === 'processed')).toHaveLength(1);
      expect(refundEvents.every((e) => e.status === 'processed' || e.status === 'ignored')).toBe(
        true,
      );
      // And the sweep has nothing left to do.
      expect(await sweep.reconcile(later(50 * MINUTE))).toMatchObject({ checked: 0 });
    }
  });

  it('only one instance runs: a held advisory lock makes the run skip', async () => {
    const me = await signedUp('lock');
    const { paymentId } = await paidSubscription(me);
    stripe.refundCreateStatus('pending');
    const r = await ask(paymentId, { amountMinor: 50 });
    stripe.setRefundStatus(r.refund.providerRefundRef!, 'succeeded');
    const skipped = await db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${billing.REFUND_RECONCILE_LOCK_NAME}, 0))`;
      return sweep.reconcile(later(31 * MINUTE));
    });
    expect(skipped).toMatchObject({ locked: true, checked: 0 });
    expect(await refundOf(r.refund.id)).toMatchObject({ status: 'pending' });
    // Released: the next run does the work.
    expect(await sweep.reconcile(later(31 * MINUTE))).toMatchObject({ locked: false, settled: 1 });
    expect(await refundOf(r.refund.id)).toMatchObject({ status: 'succeeded' });
  });
});
