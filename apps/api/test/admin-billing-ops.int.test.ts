import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P10-08 part 2, ADR-0095): billing administration part 2 through the whole
// app on a real PostgreSQL and Redis with `PAYMENTS_PROVIDER=fake` (in-memory, no network, no
// money) — operations views (reconciliation summary, problem webhook events, failed / unreconciled
// payments: identifiers only, never an idempotency key, payload hash or customer id; every read
// audited), coupon create / deactivate (step-up, reason, request key, idempotent replay, admin and
// coupon audit in one transaction, immutable terms) and plan draft versions (create / discard /
// publish on a throwaway plan; published prices immutable; old version retired with its
// subscribers); permission refusals per role, stale step-up, a customer session never gets in.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const CUSTOMER_PASSWORD = 'correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5b).toString('base64');
const FAKE_SECRET = `admin-billing-ops-int-secret-${randomUUID()}`;

let seq = 0;
let ipSeq = 0;
const freshIp = () => {
  const n = ++ipSeq;
  return `100.68.${Math.floor(n / 250)}.${(n % 250) + 1}`;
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

describe('billing administration part 2 (real PostgreSQL + Redis, fake provider)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  const http = () => request(app.getHttpServer());
  const admins = new Map<AdminRole, Admin>();
  const seededUsers: string[] = [];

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
    const email = `billingops.${role}.${Date.now()}.${++seq}@example.test`;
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
    const email = `billingops.customer.${label}.${Date.now()}.${++seq}@example.test`;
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

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}adminbillingops`;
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
    // Leave the shared run database as later files expect it: no seeded payments / webhook rows
    // the reconciliation of another file could pick up.
    if (db && seededUsers.length > 0) {
      await db.paymentWebhookEvent.deleteMany({ where: { userId: { in: seededUsers } } });
      await db.payment.deleteMany({ where: { userId: { in: seededUsers } } });
    }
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

  const key = () => randomUUID();
  const uniq = () => `${Date.now().toString(36)}${++seq}`.toUpperCase();

  /** Successful audit records of `action` with this request key (`attemptId`). */
  async function auditsFor(action: string, requestKey: string) {
    return db.adminAuditEvent.findMany({
      where: { action, outcome: 'success', details: { path: ['attemptId'], equals: requestKey } },
      orderBy: { seq: 'asc' },
    });
  }

  /** A throwaway, inactive plan with a published v1 (USD 4.99 / month on sale). */
  async function throwawayPlan(): Promise<{ key: string; id: string; v1: string }> {
    const planKey = `ops_${Date.now().toString(36)}_${++seq}`;
    const plan = await db.plan.create({
      data: { key: planKey, names: { en: planKey, fa: planKey }, sortOrder: 90, active: false },
    });
    const v1 = await db.planVersion.create({
      data: {
        planId: plan.id,
        version: 1,
        entitlements: {
          create: [
            { key: 'habits.active.max', kind: 'limit', limitValue: 10n },
            { key: 'ai.coach', kind: 'boolean', boolValue: true },
          ],
        },
        prices: {
          create: [
            {
              currency: 'USD',
              interval: 'month',
              amountMinor: 499n,
              active: true,
              placeholder: false,
            },
          ],
        },
      },
    });
    await db.planVersion.update({
      where: { id: v1.id },
      data: { status: 'published', publishedAt: new Date() },
    });
    return { key: planKey, id: plan.id, v1: v1.id };
  }

  it('a customer session never reaches the part 2 routes (401)', async () => {
    const who = await signedUp('customer-401');
    for (const [method, path] of [
      ['get', '/admin/billing/operations/reconciliation'],
      ['get', '/admin/billing/operations/webhooks'],
      ['get', '/admin/billing/operations/payments'],
      ['get', '/admin/billing/coupons'],
      ['post', '/admin/billing/coupons'],
      ['post', '/admin/billing/plans/pro/drafts'],
      ['post', `/admin/billing/plans/versions/${randomUUID()}/publish`],
    ] as const) {
      const agent = http();
      const res = await agent[method](`/api/v1${path}`)
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', who.cookie)
        .set('X-CSRF-Token', who.csrf)
        .send(
          method === 'post'
            ? { code: `NO${uniq()}`, percentOff: 50, reason: 'nope', requestKey: key() }
            : undefined,
        );
      expect({ path, status: res.status, code: res.body?.error?.code }).toEqual({
        path,
        status: 401,
        code: 'UNAUTHENTICATED',
      });
    }
  });

  it('refuses each role outside its permissions (403) and a stale step-up on every write', async () => {
    const couponBody = () => ({
      code: `R${uniq()}`,
      percentOff: 10,
      reason: 'Role check',
      requestKey: key(),
    });
    const draftBody = () => ({ reason: 'Role check', requestKey: key() });
    // Support Admin holds none of the part 2 permissions; the analyst reads plans / coupons only.
    for (const role of ['support_admin', 'read_only_analyst'] as const) {
      for (const [method, path, body] of [
        ['get', '/admin/billing/operations/reconciliation', undefined],
        ['get', '/admin/billing/operations/webhooks', undefined],
        ['get', '/admin/billing/operations/payments', undefined],
        ['post', '/admin/billing/coupons', couponBody()],
        ['post', '/admin/billing/plans/pro/drafts', draftBody()],
        ['post', `/admin/billing/plans/versions/${randomUUID()}/publish`, draftBody()],
      ] as const) {
        const res = await admin(method, path, as(role).session).send(body);
        expect({ role, path, status: res.status, code: res.body.error?.code }).toEqual({
          role,
          path,
          status: 403,
          code: 'ADMIN_PERMISSION_DENIED',
        });
      }
    }
    await admin('get', '/admin/billing/coupons', as('support_admin').session).expect(403);
    await admin('get', '/admin/billing/coupons', as('read_only_analyst').session).expect(200);
    // Billing Admin may do all of it — but only with a fresh step-up.
    const stale = await createAdmin('billing_admin');
    await staleStepUp(stale.session);
    const body = couponBody();
    for (const [path, payload] of [
      ['/admin/billing/coupons', body],
      [`/admin/billing/coupons/${randomUUID()}/deactivate`, draftBody()],
      ['/admin/billing/plans/pro/drafts', draftBody()],
      [`/admin/billing/plans/versions/${randomUUID()}/discard`, draftBody()],
      [`/admin/billing/plans/versions/${randomUUID()}/publish`, draftBody()],
    ] as const) {
      const res = await admin('post', path, stale.session).send(payload).expect(403);
      expect(res.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
    }
    expect(await db.coupon.count({ where: { code: body.code } })).toBe(0);
    expect(await db.planVersion.count({ where: { plan: { key: 'pro' }, status: 'draft' } })).toBe(
      0,
    );
    // Reads need no step-up.
    await admin('get', '/admin/billing/operations/reconciliation', stale.session).expect(200);
  });

  describe('operations views', () => {
    let customerId: string;
    const refs: Record<string, string> = {};

    beforeAll(async () => {
      const who = await signedUp('ops');
      customerId = who.id;
      seededUsers.push(who.id);
      const payment = (status: string, over: Record<string, unknown> = {}) =>
        db.payment.create({
          data: {
            userId: who.id,
            provider: 'fake',
            providerRef: `fake_ops_${uniq()}`,
            purpose: 'initial',
            planKey: 'pro',
            amountMinor: 499n,
            currency: 'USD',
            status,
            idempotencyKey: `ops-idem-${randomUUID()}`,
            ...over,
          },
        });
      refs.declined = (await payment('declined', { failureCode: 'card_declined' })).id;
      refs.unreconciled = (
        await payment('pending', {
          checkAttempts: 10,
          nextCheckAt: null,
          createdAt: new Date(Date.now() - 3 * 86_400_000),
        })
      ).id;
      refs.succeeded = (await payment('succeeded', { settledAt: new Date() })).id;
      const event = (status: string, over: Record<string, unknown> = {}) =>
        db.paymentWebhookEvent.create({
          data: {
            provider: 'fake',
            providerEventId: `evt_ops_${uniq()}`,
            userId: who.id,
            paymentId: refs.declined!,
            providerRef: `fake_ops_ref_${uniq()}`,
            kind: 'payment.declined',
            purpose: 'initial',
            amountMinor: 499n,
            currency: 'USD',
            payloadSha256: 'a'.repeat(64),
            status,
            attempts: status === 'dead' ? 6 : 1,
            occurredAt: new Date(),
            customerRef: 'cus_should_never_show',
            paymentKey: 'idem_should_never_show',
            subscriptionRef: 'sub_should_never_show',
            relatedRefs: ['in_should_never_show'],
            // Far in the future: no reconciliation run picks these up before the clean-up.
            nextAttemptAt: status === 'failed' ? new Date(Date.now() + 30 * 86_400_000) : null,
            ...over,
          },
        });
      refs.failedEvent = (await event('failed', { errorCode: 'out_of_order' })).id;
      refs.deadEvent = (await event('dead', { errorCode: 'payment_not_found' })).id;
      refs.processedEvent = (await event('processed', { processedAt: new Date() })).id;
    });

    it('reconciliation summary: counts from the database, policy, audited read', async () => {
      const res = await admin(
        'get',
        '/admin/billing/operations/reconciliation',
        as('billing_admin').session,
      ).expect(200);
      expect(Object.keys(res.body).sort()).toEqual(
        ['asOf', 'payments', 'policy', 'schedule', 'webhooks'].sort(),
      );
      expect(res.body.schedule).toBe('33 * * * *');
      expect(res.body.policy).toEqual({
        maxChecks: 10,
        pendingAfterMinutes: 15,
        webhookRetentionDays: 90,
      });
      expect(res.body.payments.unreconciled).toBeGreaterThanOrEqual(1);
      expect(res.body.payments.pending).toBeGreaterThanOrEqual(1);
      expect(res.body.payments.failedLast7Days).toBeGreaterThanOrEqual(1);
      expect(res.body.webhooks.failed).toBeGreaterThanOrEqual(1);
      expect(res.body.webhooks.dead).toBeGreaterThanOrEqual(1);
      const audit = await db.adminAuditEvent.findFirstOrThrow({
        where: { action: 'admin.billing.records_viewed', actorAdminId: as('billing_admin').id },
        orderBy: { seq: 'desc' },
      });
      expect(audit.details).toMatchObject({ view: 'reconciliation', actorRole: 'billing_admin' });
    });

    it('webhook events: problems by default, safe identifiers only, never the echoed key or payload hash', async () => {
      const res = await admin(
        'get',
        '/admin/billing/operations/webhooks?provider=fake&limit=100',
        as('owner').session,
      ).expect(200);
      const items = res.body.items as { id: string; status: string }[];
      const ids = items.map((i) => i.id);
      expect(ids).toEqual(expect.arrayContaining([refs.failedEvent, refs.deadEvent]));
      expect(ids).not.toContain(refs.processedEvent);
      expect(items.every((i) => ['received', 'failed', 'dead'].includes(i.status))).toBe(true);
      expect(Object.keys(items.find((i) => i.id === refs.deadEvent)!).sort()).toEqual(
        [
          'amountMinor',
          'attempts',
          'currency',
          'errorCode',
          'id',
          'kind',
          'nextAttemptAt',
          'occurredAt',
          'paymentId',
          'processedAt',
          'provider',
          'providerEventId',
          'providerRef',
          'purpose',
          'receivedAt',
          'status',
          'userId',
        ].sort(),
      );
      const text = JSON.stringify(res.body);
      expect(text).not.toContain('should_never_show');
      expect(text).not.toContain('a'.repeat(64));
      expect(text).not.toContain('@example.test');
      const processed = await admin(
        'get',
        '/admin/billing/operations/webhooks?status=processed&limit=100',
        as('owner').session,
      ).expect(200);
      expect((processed.body.items as { id: string }[]).map((i) => i.id)).toContain(
        refs.processedEvent,
      );
      await admin(
        'get',
        '/admin/billing/operations/webhooks?status=gone',
        as('owner').session,
      ).expect(400);
      const audit = await db.adminAuditEvent.findFirstOrThrow({
        where: { action: 'admin.billing.records_viewed', actorAdminId: as('owner').id },
        orderBy: { seq: 'desc' },
      });
      expect(audit.details).toMatchObject({ view: 'webhook_events', filter: 'processed' });
    });

    it('failed / unreconciled payments: never the idempotency key, users by id', async () => {
      const failed = await admin(
        'get',
        '/admin/billing/operations/payments?limit=100',
        as('billing_admin').session,
      ).expect(200);
      const failedIds = (failed.body.items as { id: string }[]).map((i) => i.id);
      expect(failedIds).toContain(refs.declined);
      expect(failedIds).not.toContain(refs.succeeded);
      expect(failedIds).not.toContain(refs.unreconciled);
      const row = (failed.body.items as Record<string, unknown>[]).find(
        (i) => i.id === refs.declined,
      )!;
      expect(row).toMatchObject({
        userId: customerId,
        status: 'declined',
        failureCode: 'card_declined',
        amountMinor: 499,
        currency: 'USD',
      });
      expect(JSON.stringify(failed.body)).not.toContain('ops-idem-');
      const unreconciled = await admin(
        'get',
        '/admin/billing/operations/payments?state=unreconciled&limit=100',
        as('billing_admin').session,
      ).expect(200);
      expect((unreconciled.body.items as { id: string }[]).map((i) => i.id)).toEqual(
        expect.arrayContaining([refs.unreconciled]),
      );
      expect(JSON.stringify(unreconciled.body)).not.toContain('ops-idem-');
    });

    it('the part 1 payment and subscription lists are audited now too', async () => {
      const before = await db.adminAuditEvent.count({
        where: { action: 'admin.billing.records_viewed' },
      });
      await admin(
        'get',
        `/admin/billing/payments?userId=${customerId}`,
        as('billing_admin').session,
      ).expect(200);
      await admin('get', '/admin/billing/subscriptions', as('support_admin').session).expect(200);
      const rows = await db.adminAuditEvent.findMany({
        where: { action: 'admin.billing.records_viewed' },
        orderBy: { seq: 'desc' },
        take: 2,
      });
      expect(
        await db.adminAuditEvent.count({ where: { action: 'admin.billing.records_viewed' } }),
      ).toBe(before + 2);
      expect(rows[1]).toMatchObject({ targetType: 'user', targetId: customerId });
      expect(rows[1]!.details).toMatchObject({ view: 'payments', count: 3 });
      expect(rows[0]!.details).toMatchObject({ view: 'subscriptions', actorRole: 'support_admin' });
    });
  });

  describe('coupons', () => {
    it('creates with step-up and reason, audits both logs in one go, and a retry changes nothing', async () => {
      const code = `SPRING${uniq()}`;
      const body = {
        code: code.toLowerCase(),
        amountOffIrr: 500_000,
        amountOffUsd: 200,
        planKeys: ['pro'],
        intervals: ['month'],
        validUntil: '2099-12-31',
        maxRedemptions: 100,
        reason: 'Spring campaign',
        requestKey: key(),
      };
      const res = await admin('post', '/admin/billing/coupons', as('billing_admin').session)
        .send(body)
        .expect(200);
      expect(res.body.changed).toBe(true);
      expect(res.body.item).toMatchObject({
        code,
        kind: 'fixed',
        amountOffIrr: 500_000,
        amountOffUsd: 200,
        planKeys: ['pro'],
        intervals: ['month'],
        active: true,
        claimed: 0,
        createdBy: `admin:${as('billing_admin').id}`,
      });
      const coupon = await db.coupon.findUniqueOrThrow({ where: { code } });
      expect(await db.couponAuditEvent.count({ where: { couponId: coupon.id } })).toBe(1);
      const [audit] = await auditsFor('admin.billing.coupon_created', body.requestKey);
      expect(audit).toMatchObject({
        targetType: 'coupon',
        targetId: coupon.id,
        actorAdminId: as('billing_admin').id,
        before: { exists: false },
        after: { exists: true, active: true },
      });
      expect(audit!.details).toMatchObject({
        reason: 'Spring campaign',
        coupon: code,
        amountOffIrr: 500_000,
        plans: 'pro',
        actorRole: 'billing_admin',
      });

      // The same request again (and five at once): one coupon, one record of each kind.
      const replays = await Promise.all(
        Array.from({ length: 5 }, () =>
          admin('post', '/admin/billing/coupons', as('billing_admin').session).send(body),
        ),
      );
      expect(replays.map((r) => [r.status, r.body.changed])).toEqual(
        Array.from({ length: 5 }, () => [200, false]),
      );
      expect(await db.coupon.count({ where: { code } })).toBe(1);
      expect(await auditsFor('admin.billing.coupon_created', body.requestKey)).toHaveLength(1);
      expect(await db.couponAuditEvent.count({ where: { couponId: coupon.id } })).toBe(1);

      // The key reused for another code, or the code reused with a new key → 409.
      const reused = await admin('post', '/admin/billing/coupons', as('billing_admin').session)
        .send({ ...body, code: `OTHER${uniq()}` })
        .expect(409);
      expect(reused.body.error).toMatchObject({
        code: 'ADMIN_COUPON_REFUSED',
        details: { reason: 'request_key_reused' },
      });
      const taken = await admin('post', '/admin/billing/coupons', as('owner').session)
        .send({ ...body, requestKey: key() })
        .expect(409);
      expect(taken.body.error.details.reason).toBe('code_taken');
      const refusals = await db.adminAuditEvent.count({
        where: { action: 'admin.billing.coupon_created', outcome: 'refused' },
      });
      expect(refusals).toBeGreaterThanOrEqual(2);
    });

    it('refuses invalid terms (400 / 409) and never edits a coupon: terms are immutable', async () => {
      const base = { reason: 'Bad terms', requestKey: key() };
      // Both kinds at once, neither, a 100 % coupon, an extra key → refused.
      await admin('post', '/admin/billing/coupons', as('owner').session)
        .send({ ...base, code: `BAD${uniq()}`, percentOff: 10, amountOffUsd: 100 })
        .expect(409);
      await admin('post', '/admin/billing/coupons', as('owner').session)
        .send({ ...base, code: `BAD${uniq()}` })
        .expect(409);
      await admin('post', '/admin/billing/coupons', as('owner').session)
        .send({ ...base, code: `BAD${uniq()}`, percentOff: 100 })
        .expect(400);
      await admin('post', '/admin/billing/coupons', as('owner').session)
        .send({ ...base, code: `BAD${uniq()}`, percentOff: 10, claimedCount: 5 })
        .expect(400);
      // There is no edit route, and the database refuses a change of terms.
      const code = `KEEP${uniq()}`;
      const created = await admin('post', '/admin/billing/coupons', as('owner').session)
        .send({ code, percentOff: 15, reason: 'Keep terms', requestKey: key() })
        .expect(200);
      for (const method of ['put', 'patch'] as const) {
        await admin(method, `/admin/billing/coupons/${created.body.item.id}`, as('owner').session)
          .send({ percentOff: 90 })
          .expect(404);
      }
      await expect(
        db.coupon.update({ where: { code }, data: { percentOff: 90 } }),
      ).rejects.toThrow();
      expect((await db.coupon.findUniqueOrThrow({ where: { code } })).percentOff).toBe(15);
    });

    it('deactivates one way, audited once; a repeat answers changed: false; unknown → 404', async () => {
      const code = `STOP${uniq()}`;
      const created = await admin('post', '/admin/billing/coupons', as('owner').session)
        .send({ code, percentOff: 20, reason: 'To stop', requestKey: key() })
        .expect(200);
      const id = created.body.item.id as string;
      const deactivate = { reason: 'Campaign over', requestKey: key() };
      const res = await admin(
        'post',
        `/admin/billing/coupons/${id}/deactivate`,
        as('billing_admin').session,
      )
        .send(deactivate)
        .expect(200);
      expect(res.body).toMatchObject({ changed: true, item: { id, active: false } });
      expect(res.body.item.deactivatedAt).toEqual(expect.any(String));
      const again = await admin(
        'post',
        `/admin/billing/coupons/${id}/deactivate`,
        as('billing_admin').session,
      )
        .send({ reason: 'Again', requestKey: key() })
        .expect(200);
      expect(again.body.changed).toBe(false);
      expect(
        await db.adminAuditEvent.count({
          where: { action: 'admin.billing.coupon_deactivated', targetId: id },
        }),
      ).toBe(1);
      const [audit] = await auditsFor('admin.billing.coupon_deactivated', deactivate.requestKey);
      expect(audit).toMatchObject({ before: { active: true }, after: { active: false } });
      expect(
        await db.couponAuditEvent.count({ where: { couponId: id, action: 'deactivated' } }),
      ).toBe(1);
      await admin(
        'post',
        `/admin/billing/coupons/${randomUUID()}/deactivate`,
        as('billing_admin').session,
      )
        .send({ reason: 'Nothing', requestKey: key() })
        .expect(404);
      // The list shows it (analyst may read).
      const list = await admin(
        'get',
        '/admin/billing/coupons',
        as('read_only_analyst').session,
      ).expect(200);
      expect(
        (list.body.items as { id: string; active: boolean }[]).find((c) => c.id === id),
      ).toMatchObject({ active: false });
    });
  });

  describe('plan draft versions', () => {
    it('draft → refused second draft → discard → draft → publish; published prices stay immutable', async () => {
      const plan = await throwawayPlan();
      const path = `/admin/billing/plans/${plan.key}/drafts`;
      const draftBody = {
        notes: 'Price rise',
        entitlements: { 'habits.active.max': 25 },
        prices: [
          { currency: 'USD', interval: 'month', amountMinor: 599, active: true },
          { currency: 'IRR', interval: 'month', amountMinor: 2_500_000, active: false },
        ],
        reason: 'New prices for 2027',
        requestKey: key(),
      };
      const created = await admin('post', path, as('billing_admin').session)
        .send(draftBody)
        .expect(200);
      expect(created.body.changed).toBe(true);
      const draft = (
        created.body.item.versions as {
          id: string;
          version: number;
          status: string;
          prices: unknown[];
          entitlements: { key: string; limit: number | null; enabled: boolean | null }[];
        }[]
      ).find((v) => v.status === 'draft')!;
      expect(draft.version).toBe(2);
      expect(draft.prices).toEqual(
        expect.arrayContaining([
          {
            currency: 'USD',
            interval: 'month',
            amountMinor: 599,
            active: true,
            placeholder: false,
          },
          {
            currency: 'IRR',
            interval: 'month',
            amountMinor: 2_500_000,
            active: false,
            placeholder: false,
          },
        ]),
      );
      expect(draft.entitlements).toEqual(
        expect.arrayContaining([
          { key: 'habits.active.max', kind: 'limit', enabled: null, limit: 25 },
          { key: 'ai.coach', kind: 'boolean', enabled: true, limit: null },
        ]),
      );
      // A retry is a replay; a second draft is refused; a draft cannot be assigned.
      const replay = await admin('post', path, as('billing_admin').session)
        .send(draftBody)
        .expect(200);
      expect(replay.body.changed).toBe(false);
      expect(
        await auditsFor('admin.billing.plan_draft_created', draftBody.requestKey),
      ).toHaveLength(1);
      const second = await admin('post', path, as('billing_admin').session)
        .send({ reason: 'Another', requestKey: key() })
        .expect(409);
      expect(second.body.error).toMatchObject({
        code: 'ADMIN_PLAN_EDIT_REFUSED',
        details: { reason: 'draft_exists' },
      });

      // Discard (and its retry).
      const discardBody = { reason: 'Wrong numbers', requestKey: key() };
      const discarded = await admin(
        'post',
        `/admin/billing/plans/versions/${draft.id}/discard`,
        as('billing_admin').session,
      )
        .send(discardBody)
        .expect(200);
      expect(discarded.body.changed).toBe(true);
      expect(await db.planVersion.count({ where: { id: draft.id } })).toBe(0);
      const discardReplay = await admin(
        'post',
        `/admin/billing/plans/versions/${draft.id}/discard`,
        as('billing_admin').session,
      )
        .send(discardBody)
        .expect(200);
      expect(discardReplay.body.changed).toBe(false);
      await admin(
        'post',
        `/admin/billing/plans/versions/${draft.id}/discard`,
        as('billing_admin').session,
      )
        .send({ reason: 'Gone', requestKey: key() })
        .expect(404);
      // A published version is never discarded.
      const keep = await admin(
        'post',
        `/admin/billing/plans/versions/${plan.v1}/discard`,
        as('owner').session,
      )
        .send({ reason: 'Try', requestKey: key() })
        .expect(409);
      expect(keep.body.error.details.reason).toBe('not_draft');

      // A subscriber on v1 keeps it after the publish.
      const who = await signedUp('plan-v1');
      await db.userPlanAssignment.create({
        data: {
          userId: who.id,
          planVersionId: plan.v1,
          status: 'active',
          source: 'admin',
          startsAt: new Date(),
          endsAt: new Date(Date.now() + 30 * 86_400_000),
        },
      });
      const again = await admin('post', path, as('billing_admin').session)
        .send({ ...draftBody, requestKey: key() })
        .expect(200);
      const v3 = (
        again.body.item.versions as { id: string; version: number; status: string }[]
      ).find((v) => v.status === 'draft')!;
      // A discarded draft's number is free again (drafts are deleted, never published).
      expect(v3.version).toBe(2);
      const publishBody = { reason: 'Go live with 2027 prices', requestKey: key() };
      const published = await admin(
        'post',
        `/admin/billing/plans/versions/${v3.id}/publish`,
        as('billing_admin').session,
      )
        .send(publishBody)
        .expect(200);
      expect(published.body.changed).toBe(true);
      const statuses = Object.fromEntries(
        (published.body.item.versions as { version: number; status: string }[]).map((v) => [
          v.version,
          v.status,
        ]),
      );
      expect(statuses).toEqual({ 1: 'retired', 2: 'published' });
      const [audit] = await auditsFor(
        'admin.billing.plan_version_published',
        publishBody.requestKey,
      );
      expect(audit).toMatchObject({
        targetType: 'plan',
        targetId: plan.id,
        before: { publishedVersion: 1, prices: 'USD/month 499 on' },
        after: {
          publishedVersion: 2,
          prices: 'IRR/month 2500000 off, USD/month 599 on',
        },
      });
      expect(audit!.details).toMatchObject({
        reason: 'Go live with 2027 prices',
        retiredVersion: 1,
      });
      const assignment = await db.userPlanAssignment.findFirstOrThrow({
        where: { userId: who.id },
      });
      expect(assignment.planVersionId).toBe(plan.v1);

      // Retry → replay; another key → not a draft any more.
      const publishReplay = await admin(
        'post',
        `/admin/billing/plans/versions/${v3.id}/publish`,
        as('billing_admin').session,
      )
        .send(publishBody)
        .expect(200);
      expect(publishReplay.body.changed).toBe(false);
      expect(
        await auditsFor('admin.billing.plan_version_published', publishBody.requestKey),
      ).toHaveLength(1);
      const notDraft = await admin(
        'post',
        `/admin/billing/plans/versions/${v3.id}/publish`,
        as('billing_admin').session,
      )
        .send({ reason: 'Again', requestKey: key() })
        .expect(409);
      expect(notDraft.body.error.details.reason).toBe('not_draft');

      // Published and retired prices never change (trigger).
      for (const versionId of [plan.v1, v3.id]) {
        const price = await db.planPrice.findFirstOrThrow({ where: { planVersionId: versionId } });
        await expect(
          db.planPrice.update({ where: { id: price.id }, data: { amountMinor: 1n } }),
        ).rejects.toThrow();
      }
    });

    it('refuses unsafe drafts: priced free plan, below the provider minimum, unknown plan, bad input', async () => {
      const plan = await throwawayPlan();
      const refuse = async (planKey: string, body: Record<string, unknown>, reason: string) => {
        const res = await admin(
          'post',
          `/admin/billing/plans/${planKey}/drafts`,
          as('owner').session,
        )
          .send({ reason: 'Check', requestKey: key(), ...body })
          .expect(409);
        expect(res.body.error).toMatchObject({
          code: 'ADMIN_PLAN_EDIT_REFUSED',
          details: { reason },
        });
      };
      await refuse(
        'free',
        { prices: [{ currency: 'USD', interval: 'month', amountMinor: 499, active: true }] },
        'free_plan_priced',
      );
      await refuse(
        plan.key,
        { prices: [{ currency: 'USD', interval: 'month', amountMinor: 49, active: true }] },
        'price_below_provider_minimum',
      );
      await refuse(
        plan.key,
        { prices: [{ currency: 'IRR', interval: 'month', amountMinor: 100_005, active: false }] },
        'price_not_whole_toman',
      );
      await refuse(plan.key, { entitlements: { 'ai.coach': 5 } }, 'invalid_entitlement_value');
      expect(
        await db.planVersion.count({
          where: { status: 'draft', plan: { key: { in: ['free', plan.key] } } },
        }),
      ).toBe(0);
      await admin('post', '/admin/billing/plans/no_such_plan/drafts', as('owner').session)
        .send({ reason: 'Check', requestKey: key() })
        .expect(404);
      await admin('post', `/admin/billing/plans/${plan.key}/drafts`, as('owner').session)
        .send({
          reason: 'Check',
          requestKey: key(),
          prices: [{ currency: 'USD', interval: 'month', amountMinor: 4.99, active: true }],
        })
        .expect(400);
      await admin(
        'post',
        `/admin/billing/plans/versions/${randomUUID()}/publish`,
        as('owner').session,
      )
        .send({ reason: 'Check', requestKey: key() })
        .expect(404);
    });
  });
});
