import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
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
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P9-10 part 2 / P10-08 #94 part 3, ADR-0102): the admin refund action
// through the whole app on a real PostgreSQL + Redis with Stripe's HTTP layer mocked in memory
// (`globalThis.fetch` stubbed for api.stripe.com only — no network, no money). Covers: only the
// Owner holds `payments.refund` (interim, decision #92), a fresh step-up is required, full and
// partial refunds (server-computed remainder), over-refund refused, Zarinpal refused
// (`provider_not_supported`), request-key replay, audit records written with the hold (ids and
// amounts; refusals too), reads (`payments.read`), and the final state only from webhooks.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const WEB_ORIGIN = 'http://localhost:3000';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x6d).toString('base64');
const KEY = ['sk', 'test', 'AdminRefundIntegrationNotReal'].join('_');
const WHSEC = ['whsec', 'AdminRefundIntegrationSigningAbc'].join('_');
const PRICE_ID = 'price_AdminRefundIntegrationMonthly';
const PRICE = 499; // USD cents
const DAY = 86_400_000;
const ACTION = 'admin.billing.refund_requested';

interface AdminSession {
  token: string;
  csrf: string;
}

let seq = 0;
let ipSeq = 0;
const freshIp = () => {
  const n = ++ipSeq;
  return `100.69.${Math.floor(n / 250)}.${(n % 250) + 1}`;
};
const sha256 = (token: string) => new Uint8Array(createHash('sha256').update(token).digest());

function cookieFrom(setCookie: string[] | string | undefined, name: string): string | undefined {
  for (const header of Array.isArray(setCookie) ? setCookie : [setCookie ?? '']) {
    const match = new RegExp(`^${name}=([A-Za-z0-9_-]*);`).exec(header);
    if (match) return match[1];
  }
  return undefined;
}

describe('admin refund action (real PostgreSQL + Redis, Stripe HTTP mocked)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let gateway: PaymentGateway;
  let hashPassword: (password: string) => Promise<string>;
  const sessions = new Map<AdminRole, { id: string; session: AdminSession }>();
  const userIds: string[] = [];
  const stripe = createStripeTestMock({
    secretKey: KEY,
    prices: { [PRICE_ID]: { amount: PRICE, interval: 'month' } },
    passthrough: globalThis.fetch,
  });
  const http = () => request(app.getHttpServer());

  function admin(method: 'get' | 'post', path: string, s: AdminSession) {
    const agent = http();
    let req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', `__Host-admin_session=${s.token}`);
    if (method !== 'get') req = req.set('X-CSRF-Token', s.csrf);
    return req;
  }

  function rotated(res: request.Response): AdminSession {
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no rotated cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  async function createAdmin(role: AdminRole) {
    const email = `refunds.${role}.${Date.now()}.${++seq}@example.test`;
    const { id } = await db.adminIdentity.create({
      data: { email, role, status: 'active', passwordHash: await hashPassword(PASSWORD) },
      select: { id: true },
    });
    const login = await http()
      .post('/api/v1/admin/auth/login')
      .set('X-Forwarded-For', freshIp())
      .send({ email, password: PASSWORD })
      .expect(200);
    const pre = rotated(login);
    const begun = await admin('post', '/admin/mfa/totp/enrolment', pre).expect(200);
    const secret = base32Decode(begun.body.secret as string)!;
    const res = await admin('post', '/admin/mfa/totp/enrolment/confirm', pre)
      .send({ code: hotp(secret, totpStep(Date.now())) })
      .expect(200);
    return { id, session: rotated(res) };
  }
  const as = (role: AdminRole) => sessions.get(role)!;

  async function staleStepUp(s: AdminSession): Promise<void> {
    await db.$executeRaw`
      UPDATE admin_sessions
         SET created_at = created_at - make_interval(mins => 30),
             mfa_verified_at = mfa_verified_at - make_interval(mins => 30),
             reauthenticated_at = reauthenticated_at - make_interval(mins => 30)
       WHERE token_hash = ${sha256(s.token)}`;
  }

  async function customer(): Promise<string> {
    const email = `refunds.customer.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password: 'correct horse battery staple', locale: 'en', timezone: 'UTC' })
      .expect(202);
    const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    userIds.push(id);
    return id;
  }

  const deliver = (event: Record<string, unknown>) => {
    const req: WebhookRequest = stripe.deliver(event, { secret: WHSEC });
    return http()
      .post('/api/v1/billing/webhooks/stripe')
      .set('X-Forwarded-For', freshIp())
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', req.headers[STRIPE_SIGNATURE_HEADER]!)
      .send(req.rawBody);
  };

  /** A settled Stripe subscription payment (signed checkout event) of a fresh customer. */
  async function paidStripePayment(): Promise<string> {
    const userId = await customer();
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
        userId,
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
    expect(await db.payment.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({
      status: 'succeeded',
    });
    return row.id;
  }

  const body = (extra: Record<string, unknown> = {}) => ({
    reason: 'Customer asked within the refund window',
    requestKey: randomUUID(),
    ...extra,
  });
  const refund = (paymentId: string, payload: Record<string, unknown>, role: AdminRole = 'owner') =>
    admin('post', `/admin/billing/payments/${paymentId}/refunds`, as(role).session).send(payload);
  const auditsFor = (requestKey: string) =>
    db.adminAuditEvent.findMany({
      where: { action: ACTION, details: { path: ['attemptId'], equals: requestKey } },
      orderBy: { seq: 'asc' },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}adminrefunds`;
    process.env.TRUST_PROXY = '1';
    process.env.CORS_ORIGINS = WEB_ORIGIN;
    process.env.ADMIN_CORS_ORIGINS = ADMIN_ORIGIN;
    process.env.ADMIN_MFA_ENCRYPTION_KEY = ENCRYPTION_KEY;
    process.env.PAYMENTS_PROVIDER_USD = 'stripe';
    process.env.PAYMENTS_STRIPE_SECRET_KEY = KEY;
    process.env.PAYMENTS_STRIPE_WEBHOOK_SECRET = WHSEC;
    process.env.PAYMENTS_STRIPE_PRICE_PRO_MONTHLY = PRICE_ID;
    vi.stubGlobal('fetch', stripe.fetch);
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const billing = await import('../src/modules/billing/index.js');
    app = await createApp(AppModule, {
      logger: new JsonLogger({
        service: 'api',
        level: 'error',
        format: 'json',
        includeErrorMessages: false,
        write: () => undefined,
      }),
    });
    await app.init();
    await awaitAppReady(app);
    gateway = app.get<PaymentRegistry>(billing.PAYMENT_REGISTRY).forCurrency('USD');
    const { PasswordHasher } = await import('../src/modules/identity/index.js');
    const hasher = app.get(PasswordHasher);
    hashPassword = (password) => hasher.hash(password);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    for (const role of ['owner', 'super_admin', 'billing_admin', 'support_admin'] as const) {
      sessions.set(role, await createAdmin(role));
    }
  }, 120_000);

  beforeEach(() => {
    stripe.fault(null);
    stripe.refundCreateStatus('succeeded');
  });

  afterAll(async () => {
    // Leave the shared run database as later files expect it: no seeded payments of ours.
    if (db && userIds.length > 0) {
      await db.paymentWebhookEvent.deleteMany({ where: { userId: { in: userIds } } });
      await db.payment.deleteMany({ where: { userId: { in: userIds } } });
    }
    await app?.close();
    await db?.$disconnect();
    vi.unstubAllGlobals();
    for (const name of [
      'TRUST_PROXY',
      'CORS_ORIGINS',
      'ADMIN_CORS_ORIGINS',
      'ADMIN_MFA_ENCRYPTION_KEY',
      'PAYMENTS_PROVIDER_USD',
      'PAYMENTS_STRIPE_SECRET_KEY',
      'PAYMENTS_STRIPE_WEBHOOK_SECRET',
      'PAYMENTS_STRIPE_PRICE_PRO_MONTHLY',
    ]) {
      delete process.env[name];
    }
  });

  it('only the Owner may refund (interim #92); a stale step-up is refused; reads need payments.read', async () => {
    const paymentId = await paidStripePayment();
    for (const role of ['super_admin', 'billing_admin', 'support_admin'] as const) {
      const res = await refund(paymentId, body(), role).expect(403);
      expect(res.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
    }
    const stale = await createAdmin('owner');
    await staleStepUp(stale.session);
    const res = await admin('post', `/admin/billing/payments/${paymentId}/refunds`, stale.session)
      .send(body())
      .expect(403);
    expect(res.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
    expect(await db.paymentRefund.count({ where: { paymentId } })).toBe(0);
    // Reads: Billing Admin yes (payments.read, no step-up), Support Admin no.
    await admin('get', `/admin/billing/payments/${paymentId}/refunds`, stale.session).expect(200);
    await admin('get', '/admin/billing/refunds', as('billing_admin').session).expect(200);
    await admin('get', '/admin/billing/refunds', as('support_admin').session).expect(403);
    await admin(
      'get',
      `/admin/billing/payments/${randomUUID()}/refunds`,
      as('billing_admin').session,
    ).expect(404);
  });

  it('refuses invalid input: reason with markup / bidi / too short, non-integer amount', async () => {
    const paymentId = await paidStripePayment();
    for (const payload of [
      body({ reason: '<b>refund</b> now' }),
      body({ reason: 'refund \u202Enow' }),
      body({ reason: 'ok' }),
      body({ reason: 'x'.repeat(201) }),
      body({ amountMinor: 1.5 }),
      body({ amountMinor: 0 }),
      body({ reasonCode: 'because' }),
      { reason: 'Customer asked' }, // no request key
    ]) {
      await refund(paymentId, payload).expect(400);
    }
    expect(await db.paymentRefund.count({ where: { paymentId } })).toBe(0);
  });

  it('partial, replay, over-refund refused, then the rest; final state only by webhook; audited', async () => {
    const paymentId = await paidStripePayment();
    const ownerId = as('owner').id;

    // 1. Partial refund: held and sent; still pending (never final from the answer).
    const first = body({ amountMinor: 199 });
    const res = await refund(paymentId, first).expect(200);
    expect(res.body).toMatchObject({
      changed: true,
      item: {
        paymentId,
        provider: 'stripe',
        amountMinor: 199,
        currency: 'USD',
        status: 'pending',
        origin: 'api',
        reasonCode: 'requested_by_customer',
        requestedBy: `admin:${ownerId}`,
      },
    });
    expect(res.body.item).not.toHaveProperty('idempotencyKey');
    const refundId = res.body.item.id as string;
    const call = stripe.calls.findLast((c) => c.path === '/v1/refunds')!;
    expect(call.headers['idempotency-key']).toBe(`habit-refund:refund:${first.requestKey}`);
    // The reason text never reaches the provider.
    expect(JSON.stringify(call.body)).not.toContain('refund window');
    expect(await db.payment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({
      status: 'succeeded',
      refundedMinor: 0n,
    });

    // Audit: one success record, ids and amounts.
    const [audit, ...extra] = await auditsFor(first.requestKey);
    expect(extra).toHaveLength(0);
    expect(audit).toMatchObject({
      outcome: 'success',
      actorAdminId: ownerId,
      targetType: 'payment',
      targetId: paymentId,
    });
    expect(audit!.details).toMatchObject({
      refundId,
      amountMinor: 199,
      currency: 'USD',
      refundableBeforeMinor: PRICE,
      provider: 'stripe',
      refundReason: 'requested_by_customer',
      actorRole: 'owner',
    });
    expect(audit!.before).toEqual({ refundableMinor: PRICE });
    expect(audit!.after).toEqual({ refundableMinor: PRICE - 199 });
    expect(JSON.stringify([audit!.details, audit!.before, audit!.after])).not.toContain('refund:');

    // 2. Replay: same key → same refund, nothing new (no second record, no second refund).
    const replay = await refund(paymentId, first).expect(200);
    expect(replay.body).toMatchObject({ changed: false, item: { id: refundId } });
    expect(await auditsFor(first.requestKey)).toHaveLength(1);
    expect(await db.paymentRefund.count({ where: { paymentId } })).toBe(1);
    // The same key for another amount: refused (and audited as refused).
    const reused = await refund(paymentId, { ...first, amountMinor: 50 }).expect(409);
    expect(reused.body.error).toMatchObject({
      code: 'ADMIN_REFUND_REFUSED',
      details: { reason: 'request_key_reused' },
    });

    // 3. Over-refund: more than what is left (499 − 199 held = 300) is refused, audited.
    const over = body({ amountMinor: 301 });
    const refused = await refund(paymentId, over).expect(409);
    expect(refused.body.error).toMatchObject({
      code: 'ADMIN_REFUND_REFUSED',
      details: { reason: 'exceeds_refundable' },
    });
    const [refusedAudit] = await auditsFor(over.requestKey);
    expect(refusedAudit).toMatchObject({ outcome: 'refused', targetId: paymentId });
    expect(refusedAudit!.details).toMatchObject({
      refusal: 'exceeds_refundable',
      requestedAmountMinor: 301,
    });
    expect(await db.paymentRefund.count({ where: { paymentId } })).toBe(1);

    // 4. The webhook settles the first refund.
    await deliver(
      stripe.refundObjectEvent('refund.created', res.body.item.providerRefundRef),
    ).expect(200);
    expect(await db.payment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({
      status: 'partially_refunded',
      refundedMinor: 199n,
    });

    // 5. No amount = the rest, computed by the server.
    const rest = await refund(paymentId, body({ reasonCode: 'duplicate' })).expect(200);
    expect(rest.body.item).toMatchObject({ amountMinor: 300, status: 'pending' });
    const none = await refund(paymentId, body()).expect(409);
    expect(none.body.error.details).toEqual({ reason: 'exceeds_refundable' });
    await deliver(
      stripe.refundObjectEvent('refund.updated', rest.body.item.providerRefundRef),
    ).expect(200);
    expect(await db.payment.findUniqueOrThrow({ where: { id: paymentId } })).toMatchObject({
      status: 'refunded',
      refundedMinor: 499n,
    });

    // Reads: both refunds, settled, oldest first; the recent list has them too.
    const list = await admin(
      'get',
      `/admin/billing/payments/${paymentId}/refunds`,
      as('billing_admin').session,
    ).expect(200);
    expect(list.body.items.map((r: { amountMinor: number }) => r.amountMinor)).toEqual([199, 300]);
    expect(list.body.items.every((r: { status: string }) => r.status === 'succeeded')).toBe(true);
    const recent = await admin('get', '/admin/billing/refunds?limit=5', as('owner').session).expect(
      200,
    );
    expect(recent.body.items.map((r: { id: string }) => r.id)).toContain(refundId);
    expect(
      await db.adminAuditEvent.count({
        where: {
          action: 'admin.billing.records_viewed',
          targetId: paymentId,
          details: { path: ['view'], equals: 'payment_refunds' },
        },
      }),
    ).toBe(1);
  });

  it('a full refund in one request', async () => {
    const paymentId = await paidStripePayment();
    const res = await refund(paymentId, body()).expect(200);
    expect(res.body.item).toMatchObject({ amountMinor: PRICE, status: 'pending' });
    const call = stripe.calls.findLast((c) => c.path === '/v1/refunds')!;
    expect(call.body).not.toHaveProperty('amount'); // everything not yet refunded
  });

  it('refuses Zarinpal (no refund API), an unsettled payment and an unknown one', async () => {
    const userId = await customer();
    const irr = await db.payment.create({
      data: {
        userId,
        provider: 'zarinpal',
        providerRef: `A${randomUUID().replace(/-/g, '')}`,
        purpose: 'initial',
        amountMinor: 1_990_000n,
        currency: 'IRR',
        status: 'succeeded',
        idempotencyKey: `irr-${randomUUID()}`,
      },
    });
    const zarinpal = body();
    const res = await refund(irr.id, zarinpal).expect(409);
    expect(res.body.error).toMatchObject({
      code: 'ADMIN_REFUND_REFUSED',
      details: { reason: 'provider_not_supported' },
    });
    const [audit] = await auditsFor(zarinpal.requestKey);
    expect(audit).toMatchObject({ outcome: 'refused', targetId: irr.id });
    expect(audit!.details).toMatchObject({
      refusal: 'provider_not_supported',
      provider: 'zarinpal',
    });

    const pending = await db.payment.create({
      data: {
        userId,
        provider: 'stripe',
        providerRef: `cs_test_${randomUUID().replace(/-/g, '')}`,
        purpose: 'initial',
        amountMinor: BigInt(PRICE),
        currency: 'USD',
        idempotencyKey: `pending-${randomUUID()}`,
      },
    });
    const notSettled = await refund(pending.id, body()).expect(409);
    expect(notSettled.body.error.details).toEqual({ reason: 'not_refundable' });

    const unknown = body();
    await refund(randomUUID(), unknown).expect(404);
    const [unknownAudit] = await auditsFor(unknown.requestKey);
    expect(unknownAudit).toMatchObject({ outcome: 'refused', targetId: null });
    expect(
      await db.paymentRefund.count({ where: { paymentId: { in: [irr.id, pending.id] } } }),
    ).toBe(0);
  });

  it('a provider outage keeps the amount held (503); the retry with the same key completes it', async () => {
    const paymentId = await paidStripePayment();
    const attempt = body({ amountMinor: 100 });
    stripe.fault('network');
    const res = await refund(paymentId, attempt).expect(503);
    expect(res.body.error.code).toBe('PAYMENT_UNAVAILABLE');
    expect(await db.paymentRefund.findFirstOrThrow({ where: { paymentId } })).toMatchObject({
      status: 'requested',
      amountMinor: 100n,
    });
    expect(await auditsFor(attempt.requestKey)).toHaveLength(1); // the hold was audited
    stripe.fault(null);
    const retry = await refund(paymentId, attempt).expect(200);
    expect(retry.body).toMatchObject({ item: { amountMinor: 100, status: 'pending' } });
    expect(await db.paymentRefund.count({ where: { paymentId } })).toBe(1);
  });
});
