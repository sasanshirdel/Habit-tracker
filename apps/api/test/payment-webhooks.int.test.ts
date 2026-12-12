import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  FAKE_SIGNATURE_HEADER,
  money,
  signWebhookPayload,
  type PaymentGateway,
  type PaymentRegistry,
} from '@habit/payments';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type {
  PaymentsReconcileService as PaymentsReconcileServiceType,
  PaymentWebhookService as PaymentWebhookServiceType,
} from '../src/modules/billing/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P9-07, ADR-0078): signed payment webhooks, dedupe and reconciliation on a
// real PostgreSQL + Redis, with `PAYMENTS_PROVIDER=fake` (in-memory, no network, no money). The
// webhooks are signed here exactly like the fake (and Stripe) sign them: header
// `fake-signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const SECRET = `fake-webhook-int-secret-${randomUUID()}`;
const DAY = 86_400_000;
const HOUR = 3_600_000;

describe('payment webhooks and reconciliation (whole API, fake provider)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let gateway: PaymentGateway;
  let registry: PaymentRegistry;
  let webhooks: PaymentWebhookServiceType;
  let reconciler: PaymentsReconcileServiceType;
  let seq = 0;
  let ipSeq = 0;
  let evtSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `webhooks.${label}.${Date.now()}.${++seq}@example.test`;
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

  /** A checkout at the fake plus our `payments` row for it (what P9-08's checkout will write). */
  async function paymentFor(
    who: Signed,
    opts: { amount?: number; rowAmount?: number; createdAt?: Date; purpose?: 'initial' } = {},
  ) {
    const amount = money(opts.amount ?? 990, 'USD');
    const key = `checkout-${randomUUID()}`;
    const session = await gateway.createCheckout({
      idempotencyKey: key,
      amount,
      purpose: opts.purpose ?? 'initial',
      reference: `ref-${randomUUID()}`,
      returnUrl: 'https://app.example.invalid/billing/return',
    });
    const row = await db.payment.create({
      data: {
        userId: who.id,
        provider: 'fake',
        providerRef: session.providerRef,
        purpose: opts.purpose ?? 'initial',
        planKey: 'pro',
        amountMinor: BigInt(opts.rowAmount ?? amount.amountMinor),
        currency: 'USD',
        idempotencyKey: key,
        periodEndsAt: new Date(Date.now() + 30 * DAY),
        ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
      },
    });
    return { session, row, amount };
  }

  function webhookBody(
    ref: string,
    kind: string,
    opts: { id?: string; amount?: number | null; purpose?: string } = {},
  ) {
    return JSON.stringify({
      id: opts.id ?? `evt_int_${Date.now()}_${++evtSeq}`,
      type: kind,
      ref,
      purpose: opts.purpose ?? 'initial',
      amount: opts.amount === null ? null : { amountMinor: opts.amount ?? 990, currency: 'USD' },
      at: new Date().toISOString(),
    });
  }

  const sign = (body: string, opts: { secret?: string; t?: number } = {}) =>
    signWebhookPayload({
      secret: opts.secret ?? SECRET,
      payload: body,
      timestamp: opts.t ?? Math.floor(Date.now() / 1000),
    });

  const post = (body: string, signature: string | null, provider = 'fake') => {
    const req = http()
      .post(`/api/v1/billing/webhooks/${provider}`)
      .set('X-Forwarded-For', freshIp())
      .set('Content-Type', 'application/json');
    if (signature !== null) req.set(FAKE_SIGNATURE_HEADER, signature);
    return req.send(body);
  };

  const eventsOf = (ref: string) =>
    db.paymentWebhookEvent.findMany({
      where: { providerRef: ref },
      orderBy: { receivedAt: 'asc' },
    });
  const historyOf = (userId: string) =>
    db.subscriptionEvent.findMany({
      where: { userId },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
    });
  const liveSub = (userId: string) =>
    db.userPlanAssignment.findFirst({ where: { userId }, orderBy: { startsAt: 'desc' } });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}webhooks`;
    process.env.TRUST_PROXY = '1';
    process.env.PAYMENTS_PROVIDER = 'fake';
    process.env.PAYMENTS_FAKE_WEBHOOK_SECRET = SECRET;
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
    registry = app.get<PaymentRegistry>(billing.PAYMENT_REGISTRY);
    gateway = registry.byProvider('fake')!;
    webhooks = app.get(billing.PaymentWebhookService);
    reconciler = new billing.PaymentsReconcileService(
      app.get(PrismaService),
      webhooks,
      app.get(billing.SubscriptionLifecycleService),
      registry,
    );
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
    delete process.env.PAYMENTS_PROVIDER;
    delete process.env.PAYMENTS_FAKE_WEBHOOK_SECRET;
  });

  it('a fake-signed webhook activates the subscription; a duplicate is processed once', async () => {
    const me = await signedUp('activate');
    const { session, row } = await paymentFor(me);
    const body = webhookBody(session.providerRef, 'payment.succeeded', { id: `evt_act_${row.id}` });
    const signature = sign(body);
    expect((await post(body, signature).expect(200)).body).toEqual({ received: true });

    const payment = await db.payment.findUniqueOrThrow({ where: { id: row.id } });
    expect(payment.status).toBe('succeeded');
    expect(payment.settledAt).not.toBeNull();
    const sub = await liveSub(me.id);
    expect(sub).toMatchObject({ status: 'active' });
    expect(sub!.endsAt!.getTime()).toBe(row.periodEndsAt!.getTime());
    const events = await eventsOf(session.providerRef);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      status: 'processed',
      userId: me.id,
      paymentId: row.id,
      kind: 'payment.succeeded',
      attempts: 1,
      errorCode: null,
    });
    expect(events[0]!.payloadSha256).toMatch(/^[0-9a-f]{64}$/);
    const history = await historyOf(me.id);
    expect(history.map((h) => [h.event, h.source, h.eventKey])).toEqual([
      ['activate', 'future_provider', `pay:fake:${session.providerRef}:payment.succeeded`],
    ]);

    // Same delivery again, and the same event id re-signed later: 200, nothing reprocessed.
    await post(body, signature).expect(200);
    await post(body, sign(body)).expect(200);
    const sameIdOtherBody = webhookBody(session.providerRef, 'payment.refunded', {
      id: `evt_act_${row.id}`,
    });
    await post(sameIdOtherBody, sign(sameIdOtherBody)).expect(200);
    expect(await eventsOf(session.providerRef)).toHaveLength(1);
    expect(await historyOf(me.id)).toHaveLength(1);
    expect((await liveSub(me.id))!.status).toBe('active');

    // Concurrent duplicates: still exactly one row and one transition.
    const again = webhookBody(session.providerRef, 'payment.succeeded', {
      id: `evt_par_${row.id}`,
    });
    const sig = sign(again);
    await Promise.all([post(again, sig), post(again, sig), post(again, sig)]);
    expect(await eventsOf(session.providerRef)).toHaveLength(2);
    expect(await historyOf(me.id)).toHaveLength(1);
  });

  it('forged, tampered, replayed or unsigned webhooks get 401 and write nothing', async () => {
    const me = await signedUp('forged');
    const { session, row } = await paymentFor(me);
    const body = webhookBody(session.providerRef, 'payment.succeeded');
    const good = sign(body);
    const tampered = good.replace(/v1=(.)/, (_m, c: string) => `v1=${c === '0' ? '1' : '0'}`);
    const cases: [string, string | null, string][] = [
      ['tampered signature', tampered, body],
      ['tampered body', good, body.replace('"initial"', '"renewal"')],
      ['wrong secret', sign(body, { secret: `${SECRET}-other` }), body],
      ['expired timestamp', sign(body, { t: Math.floor(Date.now() / 1000) - 301 }), body],
      ['future timestamp', sign(body, { t: Math.floor(Date.now() / 1000) + 301 }), body],
      ['missing header', null, body],
      ['malformed header', 'v1=deadbeef', body],
    ];
    for (const [label, signature, payload] of cases) {
      const res = await post(payload, signature).expect(401);
      expect(res.body.error, label).toMatchObject({
        code: 'UNAUTHENTICATED',
        message: 'Webhook rejected.',
      });
      expect(JSON.stringify(res.body), label).not.toContain(session.providerRef);
    }
    expect(await eventsOf(session.providerRef)).toHaveLength(0);
    expect((await db.payment.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('pending');
    expect(await historyOf(me.id)).toHaveLength(0);

    // Signed but not an event we understand: 400, nothing written.
    const garbage = '{"id":"x","type":"payment.exploded"}';
    expect((await post(garbage, sign(garbage)).expect(400)).body.error.code).toBe('BAD_REQUEST');
    expect(await db.paymentWebhookEvent.count({ where: { providerEventId: 'x' } })).toBe(0);
  });

  it('unknown providers and none answer 404; a browser origin is refused; bodies are bounded', async () => {
    const body = webhookBody('fake_pay_unknown', 'payment.succeeded');
    for (const provider of ['stripe', 'zarinpal', 'none', 'NOPE', 'x'.repeat(40)]) {
      const res = await post(body, sign(body), provider).expect(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    // A cross-site browser POST never reaches the handler (origin layer of the AuthGuard).
    await http()
      .post('/api/v1/billing/webhooks/fake')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', 'https://evil.example')
      .set(FAKE_SIGNATURE_HEADER, sign(body))
      .send(body)
      .expect(403);
    const big = JSON.stringify({ pad: 'x'.repeat(70 * 1024) });
    const res = await post(big, sign(big)).expect(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    expect(await db.paymentWebhookEvent.count({ where: { providerRef: 'fake_pay_unknown' } })).toBe(
      0,
    );
  });

  it('out-of-order events: a refund before the payment fails, then the retry applies it', async () => {
    const me = await signedUp('order');
    const { session, row } = await paymentFor(me);
    const refund = webhookBody(session.providerRef, 'payment.refunded', {
      id: `evt_ref_${row.id}`,
    });
    await post(refund, sign(refund)).expect(200);
    let [refundEvent] = await eventsOf(session.providerRef);
    expect(refundEvent).toMatchObject({ status: 'failed', attempts: 1, userId: null });
    expect(refundEvent!.errorCode).toMatch(/^lifecycle_/);
    expect(refundEvent!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    // Rolled back: the payment did not move.
    expect((await db.payment.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('pending');

    const paid = webhookBody(session.providerRef, 'payment.succeeded', { id: `evt_pay_${row.id}` });
    await post(paid, sign(paid)).expect(200);
    expect((await liveSub(me.id))!.status).toBe('active');

    // The reconciliation retries the failed refund once it is due.
    const counts = await reconciler.reconcile(new Date(Date.now() + HOUR));
    expect(counts.webhooksRetried).toBeGreaterThanOrEqual(1);
    [refundEvent] = (await eventsOf(session.providerRef)).filter(
      (e) => e.kind === 'payment.refunded',
    );
    expect(refundEvent).toMatchObject({ status: 'processed', attempts: 2, userId: me.id });
    expect((await db.payment.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('refunded');
    expect((await liveSub(me.id))!.status).toBe('refunded');
    expect((await historyOf(me.id)).map((h) => h.event)).toEqual(['activate', 'refund']);

    // A late `pending` after all that changes nothing (forward only).
    const late = webhookBody(session.providerRef, 'payment.pending');
    await post(late, sign(late)).expect(200);
    const lateRow = (await eventsOf(session.providerRef)).find((e) => e.kind === 'payment.pending');
    expect(lateRow).toMatchObject({ status: 'ignored', errorCode: 'stale_status' });
    expect((await db.payment.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('refunded');
  });

  it('the reconciliation retries with backoff and dead-letters what never resolves', async () => {
    const ref = `fake_pay_ghost_${randomUUID()}`;
    const body = webhookBody(ref, 'payment.succeeded');
    await post(body, sign(body)).expect(200);
    let [event] = await eventsOf(ref);
    expect(event).toMatchObject({ status: 'failed', attempts: 1, errorCode: 'unknown_reference' });

    let clock = Date.now();
    for (let i = 0; i < 12 && event!.status !== 'dead'; i += 1) {
      clock += 25 * HOUR; // past the longest backoff
      await reconciler.reconcile(new Date(clock));
      [event] = await eventsOf(ref);
    }
    expect(event).toMatchObject({ status: 'dead', attempts: 6, errorCode: 'unknown_reference' });
    expect(event!.nextAttemptAt).toBeNull();
    // Dead letters are not retried again.
    await reconciler.reconcile(new Date(clock + 25 * HOUR));
    expect((await eventsOf(ref))[0]!.attempts).toBe(6);
  });

  it('an amount mismatch in a webhook is never treated as paid (dead-lettered at once)', async () => {
    const me = await signedUp('mismatch');
    const { session, row } = await paymentFor(me);
    const body = webhookBody(session.providerRef, 'payment.succeeded', { amount: 1 });
    await post(body, sign(body)).expect(200);
    expect((await eventsOf(session.providerRef))[0]).toMatchObject({
      status: 'dead',
      errorCode: 'amount_mismatch',
    });
    expect((await db.payment.findUniqueOrThrow({ where: { id: row.id } })).status).toBe('pending');
    expect(await liveSub(me.id)).toBeNull();
  });

  it('pending redirect payments (no webhook, Zarinpal-style) are re-verified server-side', async () => {
    const me = await signedUp('redirect');
    const old = new Date(Date.now() - 20 * 60_000);
    const { session, row, amount } = await paymentFor(me, { createdAt: old });
    // Still pending at the provider: one check, then backoff.
    let counts = await reconciler.reconcile(new Date());
    expect(counts.paymentsChecked).toBeGreaterThanOrEqual(1);
    let payment = await db.payment.findUniqueOrThrow({ where: { id: row.id } });
    expect(payment).toMatchObject({ status: 'pending', checkAttempts: 1 });
    expect(payment.nextCheckAt!.getTime()).toBeGreaterThan(Date.now());
    // Not due yet: untouched.
    await reconciler.reconcile(new Date());
    expect((await db.payment.findUniqueOrThrow({ where: { id: row.id } })).checkAttempts).toBe(1);

    // The payer paid; the provider now reports success to a server-side lookup.
    await gateway.verifyReturn({
      idempotencyKey: `verify-${row.id}`,
      providerRef: session.providerRef,
      expectedAmount: amount,
    });
    counts = await reconciler.reconcile(new Date(Date.now() + HOUR));
    expect(counts.paymentsSettled).toBeGreaterThanOrEqual(1);
    payment = await db.payment.findUniqueOrThrow({ where: { id: row.id } });
    expect(payment).toMatchObject({ status: 'succeeded', checkAttempts: 2, nextCheckAt: null });
    expect((await liveSub(me.id))!.status).toBe('active');
    expect((await historyOf(me.id)).map((h) => h.eventKey)).toEqual([
      `pay:fake:${session.providerRef}:verify.succeeded`,
    ]);
    // A webhook for the same success arriving later changes nothing.
    const late = webhookBody(session.providerRef, 'payment.succeeded');
    await post(late, sign(late)).expect(200);
    expect(await historyOf(me.id)).toHaveLength(1);

    // A provider amount different from ours is a mismatch: reported, never paid, checks stop.
    const other = await signedUp('redirect-mismatch');
    const bad = await paymentFor(other, { createdAt: old, rowAmount: 991 });
    counts = await reconciler.reconcile(new Date(Date.now() + 2 * HOUR));
    expect(counts.mismatches).toBeGreaterThanOrEqual(1);
    expect(await db.payment.findUniqueOrThrow({ where: { id: bad.row.id } })).toMatchObject({
      status: 'pending',
      failureCode: 'amount_mismatch',
      nextCheckAt: null,
    });
    expect(await liveSub(other.id)).toBeNull();
  });

  it('isolation, export, cascade and retention', async () => {
    const a = await signedUp('iso-a');
    const b = await signedUp('iso-b');
    const { session, row } = await paymentFor(a);
    const body = webhookBody(session.providerRef, 'payment.succeeded');
    await post(body, sign(body)).expect(200);
    expect(await liveSub(b.id)).toBeNull();
    expect(await db.payment.count({ where: { userId: b.id } })).toBe(0);

    const exportOf = async (who: Signed) => {
      const res = await http()
        .post('/api/v1/account/export')
        .set('Cookie', who.cookie)
        .set('Origin', ORIGIN)
        .set('X-CSRF-Token', who.csrf)
        .set('X-Forwarded-For', freshIp())
        .send();
      expect(res.status).toBe(200);
      return res.body.sections.billing as { payments: Record<string, unknown>[] };
    };
    const exported = await exportOf(a);
    expect(exported.payments).toEqual([
      expect.objectContaining({
        id: row.id,
        provider: 'fake',
        providerRef: session.providerRef,
        amountMinor: 990,
        currency: 'USD',
        status: 'succeeded',
      }),
    ]);
    expect(JSON.stringify(exported)).not.toContain(row.idempotencyKey);
    expect((await exportOf(b)).payments).toEqual([]);

    // Retention: terminal webhook rows older than 90 days are purged by the reconciliation.
    const oldId = `evt_old_${randomUUID()}`;
    await db.paymentWebhookEvent.create({
      data: {
        provider: 'fake',
        providerEventId: oldId,
        providerRef: session.providerRef,
        kind: 'payment.succeeded',
        purpose: 'initial',
        payloadSha256: '0'.repeat(64),
        status: 'processed',
        occurredAt: new Date(Date.now() - 100 * DAY),
        receivedAt: new Date(Date.now() - 100 * DAY),
      },
    });
    const counts = await reconciler.reconcile(new Date());
    expect(counts.purged).toBeGreaterThanOrEqual(1);
    expect(await db.paymentWebhookEvent.count({ where: { providerEventId: oldId } })).toBe(0);

    // Cascade: deleting the user removes their payments and webhook rows.
    await db.user.delete({ where: { id: a.id } });
    expect(await db.payment.count({ where: { id: row.id } })).toBe(0);
    expect(
      await db.paymentWebhookEvent.count({ where: { providerRef: session.providerRef } }),
    ).toBe(0);
  });
});
