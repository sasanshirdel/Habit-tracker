import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P10-13 part 1, ADR-0099): security monitoring through the whole app on a
// real PostgreSQL and Redis — customer sign-in failures, the lockout, attempts while locked, a
// suspended account's sign-in and a rate-limit trip become aggregated signal rows holding only a
// type, a policy name and the client's network prefix (never the address or e-mail); admin sign-in
// failures and lockouts are read from the audit log and linked by id / seq; the overview counts
// and threshold flags; the event list filters; the on-demand audit-chain verification; every read
// audited in its transaction; Owner / Super Admin only (other roles 403, customer 401); 90-day
// retention (view and purge); the table's CHECKs.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const CUSTOMER_PASSWORD = 'correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5e).toString('base64');
const DAY_MS = 86_400_000;
const ROLES = [
  'owner',
  'super_admin',
  'billing_admin',
  'support_admin',
  'content_admin',
  'read_only_analyst',
] as const;

let seq = 0;
let ipSeq = 0;
const freshIp = () => {
  const n = ++ipSeq;
  return `100.74.${Math.floor(n / 250)}.${(n % 250) + 1}`;
};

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
  id: string;
}

describe('security monitoring (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  let flushSignals: () => Promise<number>;
  let purge: (now?: number) => Promise<number>;
  const http = () => request(app.getHttpServer());
  const sessions = new Map<AdminRole, AdminSession>();

  function admin(method: 'get' | 'post', path: string, s: AdminSession) {
    const agent = http();
    let req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', `__Host-admin_session=${s.token}`);
    if (method !== 'get') req = req.set('X-CSRF-Token', s.csrf);
    return req;
  }

  function rotated(res: request.Response): { token: string; csrf: string } {
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no rotated cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  async function createAdmin(role: AdminRole): Promise<AdminSession & { email: string }> {
    const email = `secmon.${role}.${Date.now()}.${++seq}@example.test`;
    const identity = await db.adminIdentity.create({
      data: { email, role, status: 'active', passwordHash: await hashPassword(PASSWORD) },
      select: { id: true },
    });
    const login = await http()
      .post('/api/v1/admin/auth/login')
      .set('X-Forwarded-For', freshIp())
      .send({ email, password: PASSWORD })
      .expect(200);
    const pre = { ...rotated(login), id: identity.id };
    const begun = await admin('post', '/admin/mfa/totp/enrolment', pre).expect(200);
    const secret = base32Decode(begun.body.secret as string)!;
    const res = await admin('post', '/admin/mfa/totp/enrolment/confirm', pre)
      .send({ code: hotp(secret, totpStep(Date.now())) })
      .expect(200);
    return { ...rotated(res), id: identity.id, email };
  }

  const as = (role: AdminRole) => sessions.get(role)!;

  async function register(label: string): Promise<string> {
    const email = `secmon.customer.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password: CUSTOMER_PASSWORD, locale: 'en', timezone: 'Asia/Tehran' })
      .expect(202);
    return email;
  }

  const customerLogin = (email: string, password: string, ip: string) =>
    http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', ip)
      .set('Origin', WEB_ORIGIN)
      .send({ email, password });

  const signalRows = (prefix: string) =>
    db.securitySignalEvent.findMany({
      where: { ipPrefix: prefix },
      orderBy: { firstSeenAt: 'asc' },
    });

  const sumByType = (rows: { type: string; detail: string | null; count: number }[]) => {
    const out: Record<string, number> = {};
    for (const r of rows) {
      const key = r.detail ? `${r.type}:${r.detail}` : r.type;
      out[key] = (out[key] ?? 0) + r.count;
    }
    return out;
  };

  const viewedAudits = (adminId: string) =>
    db.adminAuditEvent.findMany({
      where: { action: 'admin.security.viewed', actorAdminId: adminId },
      orderBy: { seq: 'asc' },
      select: { details: true, outcome: true },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}secmon`;
    process.env.SYSTEM_CACHE_PREFIX = `${keyPrefix}secmon-sys`;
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
    await awaitAppReady(app);
    const { PasswordHasher } = await import('../src/modules/identity/index.js');
    const { SecuritySignalsService } = await import('../src/modules/system/index.js');
    const hasher = app.get(PasswordHasher);
    const signals = app.get(SecuritySignalsService);
    hashPassword = (password) => hasher.hash(password);
    flushSignals = () => signals.flush();
    purge = (now) => signals.purgeExpired(now);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    for (const role of ROLES) sessions.set(role, await createAdmin(role));
  }, 120_000);

  afterAll(async () => {
    await db?.$disconnect();
    await app?.close();
  });

  describe('customer signals', () => {
    it('failed sign-ins, the lockout, locked attempts and the rate-limit trip are counted per prefix, without the address', async () => {
      const email = await register('brute');
      await flushSignals();
      const ip = '100.75.5.9';
      for (let i = 1; i <= 5; i += 1)
        await customerLogin(email, 'wrong password entirely', ip).expect(401);
      for (let i = 6; i <= 10; i += 1) {
        const res = await customerLogin(email, CUSTOMER_PASSWORD, ip).expect(429);
        expect(res.body.error.details.policy).toBe('login-account');
      }
      const tripped = await customerLogin(email, CUSTOMER_PASSWORD, ip).expect(429);
      expect(tripped.body.error.details.policy).toBe('auth');
      await flushSignals();

      const rows = await signalRows('100.75.5.0/24');
      expect(sumByType(rows)).toEqual({
        customer_sign_in_failed: 4,
        customer_sign_in_lockout: 1,
        customer_sign_in_locked: 5,
        'rate_limited:auth': 1,
      });
      // Identifiers only: never the e-mail address or the full client address.
      const raw = JSON.stringify(
        await db.$queryRaw`SELECT * FROM security_signal_events WHERE ip_prefix = '100.75.5.0/24'`,
      );
      expect(raw).not.toContain(email);
      expect(raw).not.toContain('100.75.5.9');
      expect(raw).not.toContain('wrong password');
    });

    it('a right password on a suspended account is a signal; no session opens', async () => {
      const email = await register('suspended');
      await db.user.update({ where: { email }, data: { suspendedAt: new Date() } });
      const res = await customerLogin(email, CUSTOMER_PASSWORD, '100.75.6.9').expect(403);
      expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED');
      await flushSignals();
      expect(sumByType(await signalRows('100.75.6.0/24'))).toEqual({
        customer_suspended_sign_in: 1,
      });
    });

    it('the table refuses free text, unknown types and full addresses (CHECKs)', async () => {
      const insert = (type: string, detail: string | null, ipPrefix: string | null) =>
        db.$executeRaw`INSERT INTO security_signal_events
          (id, first_seen_at, last_seen_at, type, detail, ip_prefix, count)
          VALUES (gen_random_uuid(), now(), now(), ${type}, ${detail}, ${ipPrefix}, 1)`;
      await expect(insert('rate_limited', 'user@example.test', null)).rejects.toThrow();
      await expect(insert('password_guess', null, null)).rejects.toThrow();
      await expect(insert('rate_limited', 'auth', '100.75.5.9')).rejects.toThrow();
      await expect(
        db.$executeRaw`INSERT INTO security_signal_events
          (id, first_seen_at, last_seen_at, type, count)
          VALUES (gen_random_uuid(), now(), now(), 'rate_limited', 0)`,
      ).rejects.toThrow();
    });
  });

  describe('admin security view', () => {
    it('reads admin sign-in failures and the lockout from the audit log, with flags and links', async () => {
      const target = await createAdmin('support_admin');
      for (let i = 0; i < 5; i += 1) {
        await http()
          .post('/api/v1/admin/auth/login')
          .set('X-Forwarded-For', '100.75.7.9')
          .send({ email: target.email, password: 'not the admin password' })
          .expect(401);
      }
      const overview = await admin('get', '/admin/security/overview', as('owner')).expect(200);
      expect(overview.body.counts.last15m.admin_sign_in_failed).toBeGreaterThanOrEqual(5);
      expect(overview.body.counts.last15m.admin_lockout).toBeGreaterThanOrEqual(1);
      expect(overview.body.counts.last24h.customer_sign_in_locked).toBeGreaterThanOrEqual(5);
      expect(overview.body.counts.last7d.rate_limited).toBeGreaterThanOrEqual(1);
      expect(overview.body.flags).toContainEqual(
        expect.objectContaining({ type: 'admin_lockout', threshold: 1, windowMinutes: 15 }),
      );
      expect(overview.body).toMatchObject({ retentionDays: 90, signalDelaySeconds: 60 });

      const events = await admin(
        'get',
        '/admin/security/events?type=admin_sign_in_failed&hours=1&limit=5',
        as('owner'),
      ).expect(200);
      expect(events.body.items).toHaveLength(5);
      const first = events.body.items[0];
      expect(first).toMatchObject({
        source: 'admin',
        type: 'admin_sign_in_failed',
        count: 1,
        ipPrefix: '100.75.7.0/24',
        reason: expect.stringMatching(/^(invalid_credentials|locked)$/),
      });
      const linked = await db.adminAuditEvent.findUniqueOrThrow({
        where: { id: first.auditEventId },
        select: { seq: true, action: true, outcome: true },
      });
      expect(linked).toEqual({
        seq: BigInt(first.auditSeq),
        action: 'admin.auth.sign_in',
        outcome: 'refused',
      });
      expect(JSON.stringify(events.body)).not.toContain(target.email);
    });

    it('filters by source and type, newest first', async () => {
      const customer = await admin(
        'get',
        '/admin/security/events?source=customer&hours=24&limit=200',
        as('super_admin'),
      ).expect(200);
      expect(customer.body.items.length).toBeGreaterThan(0);
      for (const item of customer.body.items) expect(item.source).toBe('customer');
      const times = customer.body.items.map((i: { occurredAt: string }) => i.occurredAt);
      expect([...times].sort().reverse()).toEqual(times);
      const limited = await admin(
        'get',
        '/admin/security/events?type=rate_limited&hours=24',
        as('owner'),
      ).expect(200);
      expect(limited.body.items.some((i: { detail: string }) => i.detail === 'auth')).toBe(true);
      for (const item of limited.body.items) expect(item.type).toBe('rate_limited');
      const adminOnly = await admin(
        'get',
        '/admin/security/events?source=admin',
        as('owner'),
      ).expect(200);
      for (const item of adminOnly.body.items) expect(item.source).toBe('admin');
      await admin('get', '/admin/security/events?hours=5', as('owner')).expect(400);
      await admin('get', '/admin/security/events?type=nope', as('owner')).expect(400);
      await admin('get', '/admin/security/events?limit=500', as('owner')).expect(400);
    });

    it('verifies the audit hash chain on demand (read-only) and audits every read', async () => {
      const owner = as('owner');
      const before = (await viewedAudits(owner.id)).length;
      const countBefore = await db.adminAuditEvent.count();
      const res = await admin('get', '/admin/security/audit-chain', owner).expect(200);
      expect(res.body).toMatchObject({
        intact: true,
        firstBrokenSeq: null,
        headSeq: expect.stringMatching(/^\d+$/),
        headHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect(res.body.records).toBeGreaterThanOrEqual(countBefore + 1);
      const viewed = await viewedAudits(owner.id);
      expect(viewed.length).toBe(before + 1);
      expect(viewed.at(-1)).toMatchObject({
        outcome: 'success',
        details: { view: 'audit_chain', actorRole: 'owner' },
      });
      await admin('get', '/admin/security/events?type=rate_limited', owner).expect(200);
      expect((await viewedAudits(owner.id)).at(-1)!.details).toMatchObject({
        view: 'events',
        type: 'rate_limited',
        hours: 24,
      });
    });

    it('is Owner / Super Admin only; other roles 403, a customer session 401', async () => {
      for (const role of [
        'billing_admin',
        'support_admin',
        'content_admin',
        'read_only_analyst',
      ] as const) {
        for (const path of [
          '/admin/security/overview',
          '/admin/security/events',
          '/admin/security/audit-chain',
        ]) {
          const res = await admin('get', path, as(role)).expect(403);
          expect(res.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
        }
        expect((await viewedAudits(as(role).id)).length).toBe(0);
      }
      await admin('get', '/admin/security/overview', as('super_admin')).expect(200);
      const session = await admin('get', '/admin/auth/session', as('super_admin')).expect(200);
      expect(session.body.permissions).toContain('security.read');

      const email = await register('nosy');
      const login = await customerLogin(email, CUSTOMER_PASSWORD, freshIp()).expect(200);
      const cookie = (login.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
      const res = await http()
        .get('/api/v1/admin/security/overview')
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', cookie)
        .expect(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    });

    it('keeps 90 days: older rows are never shown and the purge deletes them', async () => {
      const now = Date.now();
      const old = await db.securitySignalEvent.create({
        data: {
          firstSeenAt: new Date(now - 91 * DAY_MS),
          lastSeenAt: new Date(now - 91 * DAY_MS),
          type: 'customer_sign_in_failed',
          ipPrefix: '100.75.9.0/24',
          count: 3,
        },
      });
      const kept = await db.securitySignalEvent.create({
        data: {
          firstSeenAt: new Date(now - 89 * DAY_MS),
          lastSeenAt: new Date(now - 89 * DAY_MS),
          type: 'customer_sign_in_failed',
          ipPrefix: '100.75.9.0/24',
          count: 2,
        },
      });
      const res = await admin(
        'get',
        '/admin/security/events?source=customer&type=customer_sign_in_failed&hours=2160&limit=200',
        as('owner'),
      ).expect(200);
      const ids = res.body.items.map((i: { id: string }) => i.id);
      expect(ids).toContain(kept.id);
      expect(ids).not.toContain(old.id);
      expect(await purge(now)).toBeGreaterThanOrEqual(1);
      expect(await db.securitySignalEvent.findUnique({ where: { id: old.id } })).toBeNull();
      expect(await db.securitySignalEvent.findUnique({ where: { id: kept.id } })).not.toBeNull();
    });
  });
});
