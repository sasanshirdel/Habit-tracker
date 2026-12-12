import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P10-08 part 1, ADR-0092): billing administration through the whole app on
// a real PostgreSQL and Redis with `PAYMENTS_PROVIDER=fake` (in-memory, no network, no money) —
// read-only plans / prices / subscriptions / payments / gateways; a gateway switched off → new
// checkouts answer 503 PAYMENT_UNAVAILABLE while history keeps working, and never a credential in
// any answer; prices of a published version are immutable (no write route, database trigger);
// manual plan grant / revoke with reason, step-up, idempotent request key and audit before / after;
// permission refusals per role; a customer session never reaches the admin API.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const CUSTOMER_PASSWORD = 'correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5b).toString('base64');
const FAKE_SECRET = `admin-billing-int-secret-${randomUUID()}`;

let seq = 0;
let ipSeq = 0;
const freshIp = () => {
  const n = ++ipSeq;
  return `100.67.${Math.floor(n / 250)}.${(n % 250) + 1}`;
};
const sha256 = (token: string) => new Uint8Array(createHash('sha256').update(token).digest());

function cookieFrom(setCookie: string[] | string | undefined, name: string): string | undefined {
  for (const header of Array.isArray(setCookie) ? setCookie : [setCookie ?? '']) {
    const match = new RegExp(`^${name}=([A-Za-z0-9_-]*);`).exec(header);
    if (match) return match[1];
  }
  return undefined;
}

interface AdminSession {
  token: string;
  csrf: string;
}

interface Admin {
  id: string;
  session: AdminSession;
}

interface Customer {
  id: string;
  email: string;
  cookie: string;
  csrf: string;
}

describe('billing administration (real PostgreSQL + Redis, fake provider)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  const http = () => request(app.getHttpServer());
  const admins = new Map<AdminRole, Admin>();

  function admin(method: 'get' | 'put' | 'post' | 'patch', path: string, s: AdminSession) {
    const agent = http();
    let req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', `__Host-admin_session=${s.token}`);
    if (method !== 'get') req = req.set('X-CSRF-Token', s.csrf);
    return req;
  }

  function customer(method: 'get' | 'post', path: string, who: Customer) {
    const agent = http();
    const req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', who.cookie)
      .set('Origin', WEB_ORIGIN);
    if (method !== 'get') req.set('X-CSRF-Token', who.csrf);
    return req;
  }

  function rotated(res: request.Response): AdminSession {
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no rotated cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  async function createAdmin(role: AdminRole): Promise<Admin> {
    const email = `billing.${role}.${Date.now()}.${++seq}@example.test`;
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

  const as = (role: AdminRole) => admins.get(role)!;

  /** Moves a session's MFA / step-up times into the past (stale step-up). */
  async function staleStepUp(s: AdminSession): Promise<void> {
    await db.$executeRaw`
      UPDATE admin_sessions
         SET created_at = created_at - make_interval(mins => 30),
             mfa_verified_at = mfa_verified_at - make_interval(mins => 30),
             reauthenticated_at = reauthenticated_at - make_interval(mins => 30)
       WHERE token_hash = ${sha256(s.token)}`;
  }

  async function signedUp(label: string): Promise<Customer> {
    const email = `billing.customer.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password: CUSTOMER_PASSWORD, locale: 'fa', timezone: 'Asia/Tehran' })
      .expect(202);
    const res = await http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password: CUSTOMER_PASSWORD })
      .expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    return { id, email, cookie, csrf: res.body.csrfToken as string };
  }

  const grantBody = (over: Record<string, unknown> = {}) => ({
    planKey: 'pro',
    days: 30,
    reason: 'Support goodwill after an outage',
    requestKey: randomUUID(),
    ...over,
  });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}adminbilling`;
    process.env.TRUST_PROXY = '1';
    process.env.CORS_ORIGINS = WEB_ORIGIN;
    process.env.ADMIN_CORS_ORIGINS = ADMIN_ORIGIN;
    process.env.ADMIN_MFA_ENCRYPTION_KEY = ENCRYPTION_KEY;
    process.env.PAYMENTS_PROVIDER = 'fake';
    process.env.PAYMENTS_FAKE_WEBHOOK_SECRET = FAKE_SECRET;
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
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
    const { PasswordHasher } = await import('../src/modules/identity/index.js');
    const hasher = app.get(PasswordHasher);
    hashPassword = (password) => hasher.hash(password);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    for (const role of [
      'owner',
      'super_admin',
      'billing_admin',
      'support_admin',
      'read_only_analyst',
    ] as const) {
      admins.set(role, await createAdmin(role));
    }
  }, 120_000);

  afterAll(async () => {
    // Leave the shared run database as every other file expects it: no gateway switch.
    if (db) await db.paymentGatewaySwitch.deleteMany();
    if (app) await app.close();
    await db?.$disconnect();
    for (const key of [
      'TRUST_PROXY',
      'CORS_ORIGINS',
      'ADMIN_CORS_ORIGINS',
      'ADMIN_MFA_ENCRYPTION_KEY',
      'PAYMENTS_PROVIDER',
      'PAYMENTS_FAKE_WEBHOOK_SECRET',
    ])
      delete process.env[key];
  });

  it('a customer session never reaches the admin billing API (401)', async () => {
    const who = await signedUp('customer-401');
    for (const [method, path] of [
      ['get', '/admin/billing/plans'],
      ['get', '/admin/billing/gateways'],
      ['get', '/admin/billing/payments'],
      ['post', `/admin/billing/users/${who.id}/plan/grant`],
    ] as const) {
      const agent = http();
      const res = await agent[method](`/api/v1${path}`)
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', who.cookie)
        .set('X-CSRF-Token', who.csrf)
        .send(method === 'post' ? grantBody() : undefined);
      expect({ path, status: res.status, code: res.body?.error?.code }).toEqual({
        path,
        status: 401,
        code: 'UNAUTHENTICATED',
      });
    }
    expect(await db.userPlanAssignment.count({ where: { userId: who.id } })).toBe(0);
  });

  it('reads plans with versions, entitlements and prices in integer minor units', async () => {
    const res = await admin('get', '/admin/billing/plans', as('read_only_analyst').session).expect(
      200,
    );
    const items = res.body.items as {
      key: string;
      versions: {
        status: string;
        prices: { currency: string; amountMinor: number }[];
        entitlements: unknown[];
      }[];
    }[];
    expect(items.map((p) => p.key)).toEqual(expect.arrayContaining(['free', 'pro']));
    const pro = items.find((p) => p.key === 'pro')!;
    const published = pro.versions.find((v) => v.status === 'published')!;
    expect(published.entitlements.length).toBeGreaterThan(0);
    expect(published.prices.length).toBeGreaterThan(0);
    for (const price of published.prices) {
      expect(Number.isInteger(price.amountMinor)).toBe(true);
      expect(['IRR', 'USD']).toContain(price.currency);
    }
  });

  it('prices of a published version are immutable: no write route, the database refuses', async () => {
    for (const [method, path] of [
      ['put', '/admin/billing/plans/pro'],
      ['patch', '/admin/billing/plans/pro/prices'],
      ['post', '/admin/billing/plans'],
    ] as const) {
      const res = await admin(method, path, as('owner').session).send({ amountMinor: 1 });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    const price = await db.planPrice.findFirstOrThrow({
      where: { planVersion: { status: 'published', plan: { key: 'pro' } } },
    });
    await expect(
      db.planPrice.update({
        where: { id: price.id },
        data: { amountMinor: price.amountMinor + 100n },
      }),
    ).rejects.toThrow();
    const after = await db.planPrice.findUniqueOrThrow({ where: { id: price.id } });
    expect(after.amountMinor).toBe(price.amountMinor);
  });

  it('shows gateways as configured yes/no only — never a credential', async () => {
    const res = await admin('get', '/admin/billing/gateways', as('billing_admin').session).expect(
      200,
    );
    const byId = Object.fromEntries(
      (res.body.items as { provider: string }[]).map((g) => [g.provider, g]),
    );
    expect(byId.fake).toEqual({
      provider: 'fake',
      configured: true,
      mode: 'test',
      currencies: ['IRR', 'USD'],
      enabled: true,
      open: true,
      updatedAt: null,
    });
    expect(byId.zarinpal).toMatchObject({ configured: false, mode: null, open: false });
    expect(byId.stripe).toMatchObject({ configured: false, mode: null, open: false });
    expect(JSON.stringify(res.body)).not.toContain(FAKE_SECRET);
    expect(JSON.stringify(res.body).toLowerCase()).not.toMatch(/secret|merchant|apikey|sk_/);
  });

  it('gateway switch: Owner / Super Admin only, step-up, audited; off → checkout 503, history works', async () => {
    // Billing Admin, Support and the analyst lack `payments.providers.write` (decision #76).
    for (const role of ['billing_admin', 'support_admin', 'read_only_analyst'] as const) {
      const res = await admin('put', '/admin/billing/gateways/fake', as(role).session).send({
        enabled: false,
      });
      expect({ role, status: res.status, code: res.body.error?.code }).toEqual({
        role,
        status: 403,
        code: 'ADMIN_PERMISSION_DENIED',
      });
    }
    // A stale step-up is refused before anything changes.
    const stale = await createAdmin('super_admin');
    await staleStepUp(stale.session);
    const refused = await admin('put', '/admin/billing/gateways/fake', stale.session)
      .send({ enabled: false })
      .expect(403);
    expect(refused.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
    expect(await db.paymentGatewaySwitch.count()).toBe(0);
    // Unknown provider / `none` / a credential in the body → 400.
    await admin('put', '/admin/billing/gateways/none', as('owner').session)
      .send({ enabled: false })
      .expect(400);
    await admin('put', '/admin/billing/gateways/stripe', as('owner').session)
      .send({ enabled: false, secretKey: 'sk_test_nope' })
      .expect(400);

    const who = await signedUp('gateway');
    const open = await customer('get', '/billing/checkout/options', who).expect(200);
    expect(open.body.currencies).toEqual(['IRR', 'USD']);

    const off = await admin('put', '/admin/billing/gateways/fake', as('super_admin').session)
      .send({ enabled: false })
      .expect(200);
    expect(off.body).toMatchObject({
      provider: 'fake',
      configured: true,
      enabled: false,
      open: false,
    });
    const audit = await db.adminAuditEvent.findFirstOrThrow({
      where: { action: 'admin.billing.gateway_changed', actorAdminId: as('super_admin').id },
      orderBy: { seq: 'desc' },
    });
    expect(audit).toMatchObject({
      outcome: 'success',
      targetType: 'payment_gateway',
      targetId: 'fake',
      before: { enabled: true, stored: false },
      after: { enabled: false, stored: true },
    });
    expect(audit.details).toMatchObject({ changed: true, actorRole: 'super_admin' });

    // Off: no checkout can start, the history and the provider portal routes still answer.
    const closed = await customer('get', '/billing/checkout/options', who).expect(200);
    expect(closed.body).toEqual({ currencies: [], autoRenewal: [] });
    const start = await customer('post', '/billing/checkout', who)
      .send({ planKey: 'pro', interval: 'month', currency: 'IRR', checkoutKey: randomUUID() })
      .expect(503);
    expect(start.body.error.code).toBe('PAYMENT_UNAVAILABLE');
    await customer('get', '/billing/payments', who).expect(200);
    await customer('get', '/account/plan', who).expect(200);
    expect(await db.payment.count({ where: { userId: who.id } })).toBe(0);

    // Back on (Owner): checkouts can be offered again.
    await admin('put', '/admin/billing/gateways/fake', as('owner').session)
      .send({ enabled: true })
      .expect(200);
    const reopened = await customer('get', '/billing/checkout/options', who).expect(200);
    expect(reopened.body.currencies).toEqual(['IRR', 'USD']);

    // Switching on an unconfigured provider configures nothing.
    const stripe = await admin('put', '/admin/billing/gateways/stripe', as('owner').session)
      .send({ enabled: true })
      .expect(200);
    expect(stripe.body).toMatchObject({ provider: 'stripe', configured: false, open: false });
  });

  it('lookup: exact id or e-mail only, no fuzzy match; Support may read, the analyst may not', async () => {
    const who = await signedUp('lookup');
    const byEmail = await admin(
      'get',
      `/admin/billing/users/lookup?email=${encodeURIComponent(who.email.toUpperCase())}`,
      as('support_admin').session,
    ).expect(200);
    expect(byEmail.body).toMatchObject({
      userId: who.id,
      current: null,
      providerSubscriptionLive: false,
      subscriptions: [],
      payments: [],
    });
    expect(JSON.stringify(byEmail.body)).not.toContain(who.email);
    await admin(
      'get',
      `/admin/billing/users/lookup?userId=${who.id}`,
      as('billing_admin').session,
    ).expect(200);
    await admin(
      'get',
      `/admin/billing/users/lookup?email=${encodeURIComponent(who.email.slice(0, -3))}`,
      as('billing_admin').session,
    ).expect(404);
    await admin('get', '/admin/billing/users/lookup?email=x', as('billing_admin').session).expect(
      400,
    );
    const analyst = await admin(
      'get',
      `/admin/billing/users/lookup?userId=${who.id}`,
      as('read_only_analyst').session,
    ).expect(403);
    expect(analyst.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
  });

  it('grant: reason required, step-up, idempotent, audited; then revoke the same way', async () => {
    const who = await signedUp('grant');
    const path = `/admin/billing/users/${who.id}/plan/grant`;

    for (const role of ['support_admin', 'read_only_analyst'] as const) {
      const res = await admin('post', path, as(role).session).send(grantBody()).expect(403);
      expect(res.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
    }
    const stale = await createAdmin('billing_admin');
    await staleStepUp(stale.session);
    const staleRes = await admin('post', path, stale.session).send(grantBody()).expect(403);
    expect(staleRes.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
    await admin('post', path, as('billing_admin').session)
      .send(grantBody({ reason: '' }))
      .expect(400);
    await admin('post', path, as('billing_admin').session)
      .send(grantBody({ days: 0 }))
      .expect(400);
    await admin('post', path, as('billing_admin').session)
      .send(grantBody({ amountMinor: 0 }))
      .expect(400);
    const free = await admin('post', path, as('billing_admin').session)
      .send(grantBody({ planKey: 'free' }))
      .expect(422);
    expect(free.body.error.code).toBe('PLAN_NOT_GRANTABLE');
    await admin('post', `/admin/billing/users/${randomUUID()}/plan/grant`, as('owner').session)
      .send(grantBody())
      .expect(404);
    expect(await db.userPlanAssignment.count({ where: { userId: who.id } })).toBe(0);

    const body = grantBody({ days: 30 });
    const before = Date.now();
    const granted = await admin('post', path, as('billing_admin').session).send(body).expect(200);
    expect(granted.body.current).toMatchObject({
      userId: who.id,
      planKey: 'pro',
      status: 'active',
      source: 'admin',
    });
    const endsAt = Date.parse(granted.body.current.endsAt as string);
    expect(endsAt - before).toBeGreaterThanOrEqual(30 * 86_400_000 - 5_000);
    expect(endsAt - before).toBeLessThanOrEqual(30 * 86_400_000 + 60_000);
    const plan = await customer('get', '/account/plan', who).expect(200);
    expect(plan.body.plan.key).toBe('pro');

    // The same request again changes nothing and writes no second record.
    const replay = await admin('post', path, as('billing_admin').session).send(body).expect(200);
    expect(replay.body.current.id).toBe(granted.body.current.id);
    expect(await db.subscriptionEvent.count({ where: { userId: who.id } })).toBe(1);
    const grants = await db.adminAuditEvent.findMany({
      where: { action: 'admin.billing.plan_granted', targetId: who.id, outcome: 'success' },
    });
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      actorAdminId: as('billing_admin').id,
      targetType: 'user',
      before: { plan: 'free', status: null },
      after: { plan: 'pro', status: 'active', source: 'admin' },
    });
    expect(grants[0]!.details).toMatchObject({
      reason: 'Support goodwill after an outage',
      plan: 'pro',
      days: 30,
      attemptId: body.requestKey,
      actorRole: 'billing_admin',
    });
    expect(JSON.stringify([grants[0]!.details, grants[0]!.before, grants[0]!.after])).not.toContain(
      who.email,
    );

    // A second grant while subscribed is refused (and audited as refused).
    const again = await admin('post', path, as('billing_admin').session)
      .send(grantBody())
      .expect(409);
    expect(again.body.error).toMatchObject({
      code: 'ADMIN_PLAN_CHANGE_REFUSED',
      details: { reason: 'already_subscribed' },
    });
    expect(
      await db.adminAuditEvent.count({
        where: { action: 'admin.billing.plan_granted', targetId: who.id, outcome: 'refused' },
      }),
    ).toBeGreaterThanOrEqual(2); // the free-plan attempt and this one

    // Lists show it.
    const subs = await admin(
      'get',
      `/admin/billing/subscriptions?userId=${who.id}`,
      as('support_admin').session,
    ).expect(200);
    expect(subs.body).toMatchObject({ nextCursor: null });
    expect(subs.body.items).toHaveLength(1);

    // Revoke.
    const revokePath = `/admin/billing/users/${who.id}/plan/revoke`;
    await admin('post', revokePath, as('billing_admin').session)
      .send({ requestKey: randomUUID() })
      .expect(400);
    const revokeBody = { reason: 'Granted by mistake', requestKey: randomUUID() };
    const revoked = await admin('post', revokePath, as('billing_admin').session)
      .send(revokeBody)
      .expect(200);
    expect(revoked.body.current).toBeNull();
    expect((await customer('get', '/account/plan', who).expect(200)).body.plan.key).toBe('free');
    await admin('post', revokePath, as('billing_admin').session).send(revokeBody).expect(200);
    const revokes = await db.adminAuditEvent.findMany({
      where: { action: 'admin.billing.plan_revoked', targetId: who.id, outcome: 'success' },
    });
    expect(revokes).toHaveLength(1);
    expect(revokes[0]).toMatchObject({
      before: { plan: 'pro', status: 'active', source: 'admin' },
      after: { plan: 'pro', status: 'expired' },
    });
    expect(revokes[0]!.details).toMatchObject({ reason: 'Granted by mistake' });

    // Nothing left to revoke.
    const nothing = await admin('post', revokePath, as('billing_admin').session)
      .send({ reason: 'Again', requestKey: randomUUID() })
      .expect(409);
    expect(nothing.body.error.details).toEqual({ reason: 'no_subscription' });
  });

  it('revoke refuses a plan the admin did not grant (a paid plan is a refund question)', async () => {
    const who = await signedUp('paid');
    const { SubscriptionLifecycleService } = await import('../src/modules/billing/index.js');
    await app.get(SubscriptionLifecycleService).apply({
      userId: who.id,
      event: 'activate',
      planKey: 'pro',
      source: 'future_provider',
      periodEnd: new Date(Date.now() + 30 * 86_400_000),
    });
    const res = await admin(
      'post',
      `/admin/billing/users/${who.id}/plan/revoke`,
      as('owner').session,
    )
      .send({ reason: 'Customer asked', requestKey: randomUUID() })
      .expect(409);
    expect(res.body.error.details).toEqual({ reason: 'not_admin_granted' });
    const row = await db.userPlanAssignment.findFirstOrThrow({ where: { userId: who.id } });
    expect(row.status).toBe('active');
  });

  it('payments list: newest first, filters, no idempotency key; analysts cannot read it', async () => {
    const who = await signedUp('payments');
    await db.payment.create({
      data: {
        userId: who.id,
        provider: 'fake',
        providerRef: `fake_ref_${randomUUID()}`,
        purpose: 'initial',
        planKey: 'pro',
        amountMinor: 3_000_000n,
        currency: 'IRR',
        billingInterval: 'month',
        status: 'declined',
        failureCode: 'declined',
        idempotencyKey: `checkout:${who.id}:${randomUUID()}`,
      },
    });
    const res = await admin(
      'get',
      `/admin/billing/payments?userId=${who.id}&status=declined`,
      as('billing_admin').session,
    ).expect(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({
      userId: who.id,
      provider: 'fake',
      status: 'declined',
      amountMinor: 3_000_000,
      currency: 'IRR',
      failureCode: 'declined',
    });
    expect(res.body.items[0]).not.toHaveProperty('idempotencyKey');
    await admin('get', '/admin/billing/payments?status=nope', as('billing_admin').session).expect(
      400,
    );
    const analyst = await admin(
      'get',
      '/admin/billing/payments',
      as('read_only_analyst').session,
    ).expect(403);
    expect(analyst.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
  });
});
