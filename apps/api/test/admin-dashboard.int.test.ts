import 'reflect-metadata';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { waitForRedisReady } from './integration/app-readiness.js';

// Integration (backlog P10-06 part 2, ADR-0090, docs/admin-dashboard-metrics.md): the owner
// dashboard endpoints through the real app on a real PostgreSQL and Redis — access (every role
// holding `dashboard.read`, MFA gate, no session, customer session), the period metrics on a
// fixture whose expected values are worked out by hand from the definitions (registrations,
// churn, conversion, payment success, AI usage), the as-of-now metrics as deltas around seeded
// rows (other files share the database), health, and query validation. Only aggregates leave the
// API: the responses are checked for user ids and e-mail addresses.

const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin dashboard correct horse battery';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5b).toString('base64');
const DAY = 86_400_000;

let seq = 0;
const uniqueEmail = (label: string) => `adm.dash.${label}.${Date.now()}.${++seq}@example.test`;
let ipSeq = 0;
const freshIp = () => {
  const n = ++ipSeq;
  return `100.66.${Math.floor(n / 250)}.${(n % 250) + 1}`;
};

function cookieFrom(setCookie: string[] | string | undefined, name: string): string | undefined {
  for (const header of Array.isArray(setCookie) ? setCookie : [setCookie ?? '']) {
    const match = new RegExp(`^${name}=([A-Za-z0-9_-]*);`).exec(header);
    if (match) return match[1];
  }
  return undefined;
}

interface Session {
  token: string;
  csrf: string;
}

describe('admin dashboard metrics (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  let owner: Session;
  let proVersionId: string;
  let freeVersionId: string;
  const http = () => request(app.getHttpServer());

  const get = (path: string, s: Session) =>
    http()
      .get(`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', `__Host-admin_session=${s.token}`);

  function rotated(res: request.Response): Session {
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no rotated cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  async function signIn(email: string): Promise<Session> {
    const res = await http()
      .post('/api/v1/admin/auth/login')
      .set('X-Forwarded-For', freshIp())
      .send({ email, password: PASSWORD })
      .expect(200);
    return rotated(res);
  }

  async function createAdmin(role: AdminRole, label: string) {
    const email = uniqueEmail(label);
    await db.adminIdentity.create({
      data: { email, role, status: 'active', passwordHash: await hashPassword(PASSWORD) },
    });
    const pre = await signIn(email);
    const post = (path: string, body: object) =>
      http()
        .post(`/api/v1${path}`)
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', `__Host-admin_session=${pre.token}`)
        .set('X-CSRF-Token', pre.csrf)
        .send(body);
    const begun = await post('/admin/mfa/totp/enrolment', {}).expect(200);
    const secret = base32Decode(begun.body.secret as string)!;
    const res = await post('/admin/mfa/totp/enrolment/confirm', {
      code: hotp(secret, totpStep(Date.now())),
    }).expect(200);
    return { email, session: rotated(res) };
  }

  // ---- fixture builders (direct rows; the dashboard only reads) ----

  async function user(label: string, createdAt: Date, deletedAt: Date | null = null) {
    const row = await db.user.create({
      data: { email: uniqueEmail(label), createdAt, deletedAt },
      select: { id: true },
    });
    return row.id;
  }

  async function subscription(
    userId: string,
    status: string,
    history: { event: string; to: string; at: Date }[],
    opts: { plan?: 'pro' | 'free'; endsAt?: Date | null; source?: string } = {},
  ) {
    const first = history[0]?.at ?? new Date();
    const endsAt =
      opts.endsAt !== undefined
        ? opts.endsAt
        : status === 'trial'
          ? new Date(Date.now() + 7 * DAY)
          : null;
    const a = await db.userPlanAssignment.create({
      data: {
        userId,
        planVersionId: opts.plan === 'free' ? freeVersionId : proVersionId,
        status,
        source: opts.source ?? 'future_provider',
        startsAt: first,
        endsAt,
      },
      select: { id: true },
    });
    let from: string | null = null;
    for (const h of history) {
      await db.subscriptionEvent.create({
        data: {
          userId,
          assignmentId: a.id,
          event: h.event,
          fromStatus: from,
          toStatus: h.to,
          source: 'system',
          occurredAt: h.at,
        },
      });
      from = h.to;
    }
  }

  async function payment(
    userId: string,
    p: {
      provider?: string;
      status: string;
      currency: 'USD' | 'IRR';
      amount: number;
      interval?: 'month' | 'year' | 'lifetime' | null;
      at: Date;
      refunded?: number;
    },
  ) {
    await db.payment.create({
      data: {
        userId,
        provider: p.provider ?? 'fake',
        providerRef: `ref_${randomUUID()}`,
        purpose: 'initial',
        planKey: 'pro',
        amountMinor: BigInt(p.amount),
        refundedMinor: BigInt(p.refunded ?? 0),
        currency: p.currency,
        billingInterval: p.interval === undefined ? 'month' : p.interval,
        status: p.status,
        idempotencyKey: `dash-${randomUUID()}`,
        createdAt: p.at,
        settledAt: p.status !== 'pending' ? p.at : null,
      },
    });
  }

  async function aiEvent(
    userId: string,
    status: string,
    at: Date,
    usage: { input?: number; output?: number; cost?: number } = {},
  ) {
    const settled = ['reserved', 'succeeded', 'failed'].includes(status);
    const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
    const month = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
    const input = usage.input ?? 0;
    const output = usage.output ?? 0;
    await db.aiUsageEvent.create({
      data: {
        userId,
        requestId: settled ? randomUUID() : null,
        feature: 'coach_chat',
        provider: 'fake',
        status,
        errorCode:
          status === 'failed'
            ? 'AI_TIMEOUT'
            : status.startsWith('blocked')
              ? 'AI_QUOTA_EXCEEDED'
              : null,
        inputTokens: input,
        outputTokens: output,
        totalTokens: input + output,
        costMicros: BigInt(usage.cost ?? 0),
        currency: 'USD',
        quotaDay: settled ? day : null,
        quotaMonth: settled ? month : null,
        budgetMonth: settled ? month : null,
        createdAt: at,
      },
    });
  }

  async function session(userId: string, lastUsedAt: Date) {
    await db.userSession.create({
      data: {
        userId,
        tokenHash: new Uint8Array(createHash('sha256').update(randomBytes(32)).digest()),
        lastUsedAt,
        createdAt: lastUsedAt,
        expiresAt: new Date(Date.now() + 30 * DAY),
      },
    });
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}admindash`;
    process.env.TRUST_PROXY = '1';
    process.env.CORS_ORIGINS = WEB_ORIGIN;
    process.env.ADMIN_CORS_ORIGINS = ADMIN_ORIGIN;
    process.env.ADMIN_MFA_ENCRYPTION_KEY = ENCRYPTION_KEY;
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
    const { RedisConnection } = await import('../src/queue/index.js');
    const connection = app.get(RedisConnection);
    await waitForRedisReady(connection);
    const { PasswordHasher } = await import('../src/modules/identity/index.js');
    const hasher = app.get(PasswordHasher);
    hashPassword = (password) => hasher.hash(password);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    const version = (key: string) =>
      db.planVersion.findFirstOrThrow({
        where: { status: 'published', plan: { key } },
        select: { id: true },
      });
    proVersionId = (await version('pro')).id;
    freeVersionId = (await version('free')).id;
    owner = (await createAdmin('owner', 'owner')).session;
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    for (const key of [
      'TRUST_PROXY',
      'CORS_ORIGINS',
      'ADMIN_CORS_ORIGINS',
      'ADMIN_MFA_ENCRYPTION_KEY',
    ])
      delete process.env[key];
  });

  describe('access', () => {
    const paths = [
      '/admin/dashboard/overview',
      '/admin/dashboard/period',
      '/admin/dashboard/health',
    ];

    it('every role holding dashboard.read reads all three endpoints, no step-up', async () => {
      // ADR-0086: all six roles hold `dashboard.read` (aggregates only; analysts included).
      for (const role of [
        'super_admin',
        'billing_admin',
        'support_admin',
        'content_admin',
        'read_only_analyst',
      ] as const) {
        const admin = await createAdmin(role, `reader-${role}`);
        for (const path of paths) await get(path, admin.session).expect(200);
      }
      for (const path of paths) await get(path, owner).expect(200);
    });

    it('refuses a password-only session (403), no session and a customer session (401)', async () => {
      const admin = await createAdmin('read_only_analyst', 'pre-mfa');
      const pre = await signIn(admin.email);
      const email = uniqueEmail('customer');
      await http()
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', freshIp())
        .send({ email, password: PASSWORD, locale: 'en', timezone: 'UTC' })
        .expect(202);
      const customer = await http()
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', freshIp())
        .send({ email, password: PASSWORD })
        .expect(200);
      const token = cookieFrom(customer.headers['set-cookie'], '__Host-session')!;
      for (const path of paths) {
        const mfa = await get(path, pre).expect(403);
        expect(mfa.body.error.code).toBe('ADMIN_MFA_REQUIRED');
        await http().get(`/api/v1${path}`).set('X-Forwarded-For', freshIp()).expect(401);
        const res = await http()
          .get(`/api/v1${path}`)
          .set('X-Forwarded-For', freshIp())
          .set('Cookie', `__Host-session=${token}`)
          .expect(401);
        expect(res.body.error.code).toBe('UNAUTHENTICATED');
      }
    });
  });

  describe('period metrics on a fixture (January 2020, UTC)', () => {
    const at = (iso: string) => new Date(iso);

    it('match the written definitions', async () => {
      // Subscribers before the period.
      const u1 = await user('u1', at('2019-12-10T10:00:00Z'));
      await payment(u1, {
        status: 'succeeded',
        currency: 'USD',
        amount: 499,
        at: at('2019-12-10T10:05:00Z'),
      });
      await subscription(u1, 'active', [
        { event: 'activate', to: 'active', at: at('2019-12-10T10:05:00Z') },
      ]);

      const u2 = await user('u2', at('2019-12-15T08:00:00Z'));
      await payment(u2, {
        provider: 'zarinpal',
        status: 'succeeded',
        currency: 'IRR',
        amount: 25_000_000,
        interval: 'year',
        at: at('2019-12-15T08:10:00Z'),
      });
      await subscription(u2, 'expired', [
        { event: 'activate', to: 'active', at: at('2019-12-15T08:10:00Z') },
        { event: 'expire', to: 'expired', at: at('2020-01-20T00:00:00Z') },
      ]);

      // Granted, never paid: not a subscriber for churn.
      const u3 = await user('u3', at('2019-12-20T12:00:00Z'));
      await subscription(
        u3,
        'active',
        [{ event: 'admin_grant', to: 'active', at: at('2019-12-20T12:00:00Z') }],
        { source: 'admin' },
      );

      // Canceled during the period: still in its paid period at the end → retained.
      const u4 = await user('u4', at('2019-12-01T09:00:00Z'));
      await payment(u4, {
        status: 'succeeded',
        currency: 'USD',
        amount: 4999,
        interval: 'year',
        at: at('2019-12-01T09:01:00Z'),
      });
      await subscription(
        u4,
        'canceled',
        [
          { event: 'activate', to: 'active', at: at('2019-12-01T09:01:00Z') },
          { event: 'cancel', to: 'canceled', at: at('2020-01-10T00:00:00Z') },
        ],
        { endsAt: at('2020-12-01T09:01:00Z') },
      );

      // Registered and converted in the period.
      const u5 = await user('u5', at('2020-01-05T15:00:00Z'));
      await payment(u5, {
        status: 'succeeded',
        currency: 'USD',
        amount: 499,
        at: at('2020-01-06T09:00:00Z'),
      });
      await subscription(u5, 'active', [
        { event: 'activate', to: 'active', at: at('2020-01-06T09:00:00Z') },
      ]);

      // Registered, a canceled and a pending payment, never paid.
      const u6 = await user('u6', at('2020-01-07T00:00:00Z'));
      await payment(u6, {
        provider: 'zarinpal',
        status: 'canceled',
        currency: 'IRR',
        amount: 2_500_000,
        at: at('2020-01-07T01:00:00Z'),
      });
      await payment(u6, {
        status: 'pending',
        currency: 'USD',
        amount: 499,
        at: at('2020-01-08T01:00:00Z'),
      });

      // Registered on the last day, declined.
      const u7 = await user('u7', at('2020-01-31T23:59:59Z'));
      await payment(u7, {
        status: 'declined',
        currency: 'USD',
        amount: 499,
        at: at('2020-01-31T23:59:59.500Z'),
      });

      // Outside the period: not counted.
      await user('u8', at('2020-02-01T00:00:00Z'));
      await user('u0', at('2019-12-31T23:59:59.999Z'));

      // AI usage in the period.
      await aiEvent(u1, 'succeeded', at('2020-01-03T10:00:00Z'), {
        input: 100,
        output: 50,
        cost: 1000,
      });
      await aiEvent(u1, 'succeeded', at('2020-01-04T10:00:00Z'), {
        input: 100,
        output: 50,
        cost: 1000,
      });
      await aiEvent(u5, 'failed', at('2020-01-09T10:00:00Z'), { input: 10 });
      await aiEvent(u6, 'blocked_quota', at('2020-01-09T11:00:00Z'));

      const res = await get('/admin/dashboard/period?from=2020-01-01&to=2020-01-31', owner).expect(
        200,
      );
      const body = res.body;
      expect(body.period).toEqual({
        from: '2020-01-01',
        to: '2020-01-31',
        startsAt: '2020-01-01T00:00:00.000Z',
        endsAt: '2020-02-01T00:00:00.000Z',
      });
      expect(body.definitionsVersion).toBe(1);

      // Registrations: u5, u6, u7.
      expect(body.registrations.total).toBe(3);
      expect(body.registrations.daily).toHaveLength(31);
      expect(
        (body.registrations.daily as { day: string; count: number }[]).filter((d) => d.count > 0),
      ).toEqual([
        { day: '2020-01-05', count: 1 },
        { day: '2020-01-07', count: 1 },
        { day: '2020-01-31', count: 1 },
      ]);

      // Churn: at start {u1, u2, u4}; at end {u1, u4, u5}; churned {u2} → 1 / 3.
      expect(body.churn).toEqual({
        status: 'ok',
        numerator: 1,
        denominator: 3,
        rate: 0.3333,
        subscribersAtStart: 3,
        subscribersAtEnd: 3,
      });

      // Conversion: cohort {u5, u6, u7}, paid {u5} → 1 / 3; first payments in January: u5.
      expect(body.conversion).toEqual({
        status: 'ok',
        numerator: 1,
        denominator: 3,
        rate: 0.3333,
        newPayingCustomers: 1,
      });

      // Payments created in January: paid u5; failed u6 (canceled), u7 (declined); pending u6.
      expect(body.payments).toEqual({
        successRate: { status: 'ok', numerator: 1, denominator: 3, rate: 0.3333 },
        pending: 1,
        byProvider: [
          {
            provider: 'fake',
            successRate: { status: 'ok', numerator: 1, denominator: 2, rate: 0.5 },
            pending: 1,
          },
          {
            provider: 'zarinpal',
            successRate: { status: 'ok', numerator: 0, denominator: 1, rate: 0 },
            pending: 0,
          },
        ],
        paidMinor: [{ currency: 'USD', amountMinor: '499' }],
        refundedMinor: [],
      });

      expect(body.ai).toEqual({
        requests: 4,
        succeeded: 2,
        failed: 1,
        blocked: 1,
        users: 3,
        inputTokens: '210',
        outputTokens: '100',
        totalTokens: '310',
        costMicros: [{ currency: 'USD', amountMicros: '2000' }],
        errorRate: { status: 'ok', numerator: 1, denominator: 3, rate: 0.3333 },
        providers: ['fake'],
      });

      // Aggregates only: no user id or address in the answer.
      const text = JSON.stringify(body);
      for (const id of [u1, u2, u3, u4, u5, u6, u7]) expect(text).not.toContain(id);
      expect(text).not.toContain('@example.test');

      // An empty period: zero counts, rates unavailable — never invented.
      const empty = await get(
        '/admin/dashboard/period?from=2001-03-01&to=2001-03-02',
        owner,
      ).expect(200);
      expect(empty.body.registrations).toEqual({
        total: 0,
        daily: [
          { day: '2001-03-01', count: 0 },
          { day: '2001-03-02', count: 0 },
        ],
      });
      expect(empty.body.churn.status).toBe('unavailable');
      expect(empty.body.conversion.status).toBe('unavailable');
      expect(empty.body.payments.successRate.status).toBe('unavailable');
      expect(empty.body.ai.errorRate.status).toBe('unavailable');
      expect(empty.body.ai.requests).toBe(0);
    });
  });

  describe('overview (as of now)', () => {
    type Overview = {
      users: {
        total: number;
        pendingDeletion: number;
        active: { dau: number; wau: number; mau: number };
      };
      subscriptions: { byStatus: Record<string, number>; paying: number; unpaid: number };
      revenue: {
        byCurrency: {
          currency: string;
          recurringSubscribers: number;
          mrrMinor: string;
          arrMinor: string;
          lifetimeCustomers: number;
          unknownIntervalSubscribers: number;
        }[];
      };
      unavailable: Record<string, { status: string; reason: string }>;
    };
    const read = async () =>
      (await get('/admin/dashboard/overview', owner).expect(200)).body as Overview;
    const cur = (o: Overview, c: string) =>
      o.revenue.byCurrency.find((r) => r.currency === c) ?? {
        currency: c,
        recurringSubscribers: 0,
        mrrMinor: '0',
        arrMinor: '0',
        lifetimeCustomers: 0,
        unknownIntervalSubscribers: 0,
      };

    it('counts users, activity, subscriptions and MRR / ARR per currency', async () => {
      const before = await read();
      const now = Date.now();
      const ago = (ms: number) => new Date(now - ms);

      const a = await user('ov-a', ago(DAY * 40));
      await payment(a, {
        status: 'succeeded',
        currency: 'USD',
        amount: 499,
        interval: 'month',
        at: ago(DAY * 2),
      });
      // An older payment of the same subscriber is not counted (latest backing payment only).
      await payment(a, {
        status: 'succeeded',
        currency: 'USD',
        amount: 399,
        interval: 'month',
        at: ago(DAY * 32),
      });
      await subscription(a, 'active', [{ event: 'activate', to: 'active', at: ago(DAY * 32) }]);
      await session(a, ago(60_000));

      const b = await user('ov-b', ago(DAY * 40));
      await payment(b, {
        provider: 'zarinpal',
        status: 'succeeded',
        currency: 'IRR',
        amount: 12_000_000,
        interval: 'year',
        at: ago(DAY * 3),
      });
      await subscription(b, 'active', [{ event: 'activate', to: 'active', at: ago(DAY * 3) }]);
      await session(b, ago(DAY * 3));

      const c = await user('ov-c', ago(DAY * 40));
      await payment(c, {
        status: 'succeeded',
        currency: 'USD',
        amount: 499,
        interval: null,
        at: ago(DAY * 5),
      });
      await subscription(c, 'active', [{ event: 'activate', to: 'active', at: ago(DAY * 5) }]);
      await session(c, ago(DAY * 20));

      const d = await user('ov-d', ago(DAY * 40));
      await subscription(d, 'active', [{ event: 'admin_grant', to: 'active', at: ago(DAY * 5) }], {
        source: 'admin',
      });
      // Activity older than 30 days does not count.
      await session(d, ago(DAY * 31));

      const e = await user('ov-e', ago(DAY * 2));
      await subscription(e, 'trial', [{ event: 'start_trial', to: 'trial', at: ago(DAY * 2) }]);

      const f = await user('ov-f', ago(DAY * 40));
      await payment(f, {
        provider: 'zarinpal',
        status: 'succeeded',
        currency: 'IRR',
        amount: 90_000_000,
        interval: 'lifetime',
        at: ago(DAY * 6),
      });
      await subscription(f, 'active', [{ event: 'activate', to: 'active', at: ago(DAY * 6) }]);

      // A fully refunded payment does not back a subscription (the state would be `refunded`).
      const h = await user('ov-h', ago(DAY * 40));
      await payment(h, {
        status: 'refunded',
        currency: 'USD',
        amount: 499,
        refunded: 499,
        at: ago(DAY * 4),
      });
      await subscription(h, 'refunded', [
        { event: 'activate', to: 'active', at: ago(DAY * 4) },
        { event: 'refund', to: 'refunded', at: ago(DAY * 3) },
      ]);

      // Deleted by its owner: not in totals or activity.
      const g = await user('ov-g', ago(DAY * 40), ago(DAY));
      await session(g, ago(60_000));

      const after = await read();
      expect(after.users.total - before.users.total).toBe(7); // a b c d e f h
      expect(after.users.pendingDeletion - before.users.pendingDeletion).toBe(1);
      expect(after.users.active.dau - before.users.active.dau).toBe(1); // a
      expect(after.users.active.wau - before.users.active.wau).toBe(2); // a b
      expect(after.users.active.mau - before.users.active.mau).toBe(3); // a b c
      const status = (o: Overview, s: string) => o.subscriptions.byStatus[s] ?? 0;
      expect(status(after, 'active') - status(before, 'active')).toBe(5); // a b c d f
      expect(status(after, 'trial') - status(before, 'trial')).toBe(1);
      expect(after.subscriptions.paying - before.subscriptions.paying).toBe(4); // a b c f
      expect(after.subscriptions.unpaid - before.subscriptions.unpaid).toBe(1); // d

      const usd = (o: Overview) => cur(o, 'USD');
      const irr = (o: Overview) => cur(o, 'IRR');
      const diff = (x: string, y: string) => (BigInt(x) - BigInt(y)).toString();
      expect(diff(usd(after).mrrMinor, usd(before).mrrMinor)).toBe('499');
      expect(diff(usd(after).arrMinor, usd(before).arrMinor)).toBe('5988');
      expect(usd(after).recurringSubscribers - usd(before).recurringSubscribers).toBe(1);
      expect(usd(after).unknownIntervalSubscribers - usd(before).unknownIntervalSubscribers).toBe(
        1,
      );
      // IRR yearly 12,000,000 → MRR + 1,000,000 (when no other yearly IRR remainder shifts the rounding).
      expect(BigInt(irr(after).arrMinor) - BigInt(irr(before).arrMinor)).toBe(12_000_000n);
      expect(irr(after).lifetimeCustomers - irr(before).lifetimeCustomers).toBe(1);
      expect(irr(after).recurringSubscribers - irr(before).recurringSubscribers).toBe(1);

      expect(after.unavailable).toEqual({
        acquisitionChannels: { status: 'unavailable', reason: 'no_source' },
        onboardingCompletion: { status: 'unavailable', reason: 'no_source' },
      });
      const text = JSON.stringify(after);
      for (const id of [a, b, c, d, e, f, g, h]) expect(text).not.toContain(id);
    });
  });

  describe('health', () => {
    it('reports dependencies and payment backlog counts', async () => {
      const res = await get('/admin/dashboard/health', owner).expect(200);
      expect(res.body).toMatchObject({ database: 'up', redis: 'up' });
      for (const key of ['webhookBacklog', 'webhookDeadLast7Days', 'paymentsPendingOverOneHour']) {
        expect(Number.isInteger(res.body[key])).toBe(true);
      }
    });
  });

  describe('period validation', () => {
    it('refuses malformed, reversed, too long and future periods', async () => {
      const today = new Date().toISOString().slice(0, 10);
      const tomorrow = new Date(Date.now() + DAY).toISOString().slice(0, 10);
      for (const query of [
        'from=2020-01-31&to=2020-01-01',
        'from=2019-01-01&to=2020-01-02',
        `from=${today}&to=${tomorrow}`,
        'from=2020-01-01',
        'from=2020-02-30&to=2020-03-01',
        'from=2020-1-1&to=2020-01-02',
        'from=2020-01-01&to=2020-01-02&userId=x',
      ]) {
        const res = await get(`/admin/dashboard/period?${query}`, owner);
        expect(res.status, query).toBe(400);
      }
      // 366 days is the longest period; the default is the 30 days ending today.
      await get('/admin/dashboard/period?from=2019-01-01&to=2020-01-01', owner).expect(200);
      const fallback = await get('/admin/dashboard/period', owner).expect(200);
      expect(fallback.body.period.to).toBe(today);
      expect(fallback.body.registrations.daily).toHaveLength(30);
    });
  });
});
