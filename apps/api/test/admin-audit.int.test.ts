import 'reflect-metadata';
import { createHash } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { recordAdminAudit, REDACTED } from '../src/modules/admin/admin-audit.js';
import { AdminAuditService } from '../src/modules/admin/admin-audit.service.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { waitForRedisReady } from './integration/app-readiness.js';

// Integration (backlog P10-05, ADR-0087): the admin audit log through the real app on a real
// PostgreSQL and Redis — an audit record for every admin flow (sign-in success / failure /
// lockout, sign-out, MFA enrolment, verification, recovery-code use, MFA lockout, recovery-code
// regeneration, factor removal, step-up, admin management with before/after state, enrolment
// with an invalid token, permission and step-up denials), the request context (request id,
// client network prefix, clipped user agent), the redaction guard, the viewer
// (`GET /api/v1/admin/audit-events`: filters, cursor pagination, permission refusal, customer
// session 401), the append-only trigger and the hash chain (links, concurrency, tamper detection,
// READ COMMITTED only). Every address and client address is unique.
/** JSON of database rows (audit `seq` is a BigInt since P10-05). */
const dump = (value: unknown) =>
  JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin audit correct horse battery';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5a).toString('base64');

let seq = 0;
const uniqueEmail = (label: string) => `adm.audit.${label}.${Date.now()}.${++seq}@example.test`;
let ipSeq = 0;
/** A fresh client address (shared address space 100.65/16) for one request. */
const freshIp = () => {
  const n = ++ipSeq;
  return `100.65.${Math.floor(n / 250)}.${(n % 250) + 1}`;
};
const sha256 = (token: string) => new Uint8Array(createHash('sha256').update(token).digest());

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

interface Admin {
  id: string;
  email: string;
  role: AdminRole;
  secret: Buffer;
  session: Session;
  recoveryCodes: string[];
}

describe('admin audit log (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let audit: AdminAuditService;
  let hashPassword: (password: string) => Promise<string>;
  const http = () => request(app.getHttpServer());
  const cookie = (s: Session) => `__Host-admin_session=${s.token}`;

  function call(
    method: 'get' | 'post' | 'put' | 'delete',
    path: string,
    s: Session,
    body?: object,
    ip = freshIp(),
  ): request.Test {
    let req = http()[method](`/api/v1${path}`).set('X-Forwarded-For', ip).set('Cookie', cookie(s));
    if (method !== 'get') req = req.set('X-CSRF-Token', s.csrf);
    return body ? req.send(body) : req;
  }

  function rotated(res: request.Response): Session {
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no rotated cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  const login = (email: string, password = PASSWORD, ip = freshIp()) =>
    http().post('/api/v1/admin/auth/login').set('X-Forwarded-For', ip).send({ email, password });

  async function signIn(email: string): Promise<Session> {
    return rotated(await login(email).expect(200));
  }

  async function nextCode(adminId: string, secret: Buffer): Promise<string> {
    const factor = await db.adminMfaFactor.findFirstOrThrow({ where: { adminId, kind: 'totp' } });
    const last =
      factor.totpLastStep === null ? totpStep(Date.now()) - 1 : Number(factor.totpLastStep);
    return hotp(secret, Math.max(last + 1, totpStep(Date.now()) - 1));
  }

  async function createAdmin(role: AdminRole, label: string): Promise<Admin> {
    const email = uniqueEmail(label);
    const { id } = await db.adminIdentity.create({
      data: { email, role, status: 'active', passwordHash: await hashPassword(PASSWORD) },
      select: { id: true },
    });
    const pre = await signIn(email);
    const begun = await call('post', '/admin/mfa/totp/enrolment', pre).expect(200);
    const secret = base32Decode(begun.body.secret as string)!;
    const res = await call('post', '/admin/mfa/totp/enrolment/confirm', pre, {
      code: hotp(secret, totpStep(Date.now())),
    }).expect(200);
    return {
      id,
      email,
      role,
      secret,
      session: rotated(res),
      recoveryCodes: res.body.recoveryCodes as string[],
    };
  }

  /** The audit records about / by one admin, oldest first, as `action:outcome`. */
  async function trail(adminId: string): Promise<string[]> {
    const rows = await db.adminAuditEvent.findMany({
      where: { OR: [{ targetAdminId: adminId }, { actorAdminId: adminId }] },
      orderBy: { seq: 'asc' },
    });
    return rows.map((r) => `${r.action}:${r.outcome}`);
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}adminaudit`;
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
    audit = app.get(AdminAuditService);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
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

  describe('events for every admin flow', () => {
    it('records sign-in, MFA enrolment and sign-out with minimised request context', async () => {
      const email = uniqueEmail('flow');
      const { id } = await db.adminIdentity.create({
        data: {
          email,
          role: 'support_admin',
          status: 'active',
          passwordHash: await hashPassword(PASSWORD),
        },
        select: { id: true },
      });
      const longAgent = `Mozilla/5.0 (X11; Linux x86_64) ${'x'.repeat(400)}`;
      const res = await http()
        .post('/api/v1/admin/auth/login')
        .set('X-Forwarded-For', '203.0.113.77')
        .set('User-Agent', longAgent)
        .set('X-Request-Id', 'audit-req-000001')
        .send({ email, password: PASSWORD })
        .expect(200);
      const pre = rotated(res);
      const signIn = await db.adminAuditEvent.findFirstOrThrow({
        where: { action: 'admin.auth.sign_in', targetAdminId: id, outcome: 'success' },
      });
      expect(signIn).toMatchObject({
        actorType: 'admin',
        actorAdminId: id,
        targetType: 'admin_identity',
        targetId: id,
        requestId: 'audit-req-000001',
        ipPrefix: '203.0.113.0/24',
      });
      expect(signIn.actorSessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(signIn.userAgent).toHaveLength(256);
      expect(dump(signIn)).not.toContain('203.0.113.77');

      const begun = await call('post', '/admin/mfa/totp/enrolment', pre).expect(200);
      const secret = base32Decode(begun.body.secret as string)!;
      await call('post', '/admin/mfa/totp/enrolment/confirm', pre, { code: '000000' }).expect(401);
      const confirmed = await call('post', '/admin/mfa/totp/enrolment/confirm', pre, {
        code: hotp(secret, totpStep(Date.now())),
      }).expect(200);
      const session = rotated(confirmed);
      await http()
        .post('/api/v1/admin/auth/logout')
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', cookie(session))
        .set('X-CSRF-Token', session.csrf)
        .expect(204);

      expect(await trail(id)).toEqual([
        'admin.auth.sign_in:success',
        'admin.mfa.totp_enrolment_started:success',
        'admin.mfa.totp_enrolled:refused',
        'admin.mfa.totp_enrolled:success',
        'admin.auth.sign_out:success',
      ]);
      const rows = dump(await db.adminAuditEvent.findMany({ where: { targetAdminId: id } }));
      expect(rows).not.toContain(begun.body.secret as string);
      expect(rows).not.toContain(PASSWORD);
      for (const code of confirmed.body.recoveryCodes as string[]) expect(rows).not.toContain(code);
    });

    it('records failed sign-ins (no address stored) and the lockout', async () => {
      const email = uniqueEmail('lock');
      const { id } = await db.adminIdentity.create({
        data: {
          email,
          role: 'support_admin',
          status: 'active',
          passwordHash: await hashPassword(PASSWORD),
        },
        select: { id: true },
      });
      for (let i = 0; i < 5; i++) await login(email, 'wrong password here').expect(401);
      await login(email).expect(429);
      const rows = await db.adminAuditEvent.findMany({
        where: {
          OR: [{ targetAdminId: id }, { action: 'admin.auth.sign_in', actorType: 'anonymous' }],
        },
        orderBy: { seq: 'asc' },
      });
      const mine = rows.filter((r) => r.targetAdminId === id);
      expect(mine.map((r) => `${r.action}:${r.outcome}`)).toEqual([
        ...Array<string>(5).fill('admin.auth.sign_in:refused'),
        'admin.auth.lockout:success',
      ]);
      expect(mine[0]).toMatchObject({ actorType: 'anonymous', actorAdminId: null });
      expect(mine[0]!.details).toEqual({ reason: 'invalid_credentials' });
      expect(mine[5]!.details).toMatchObject({ scope: 'sign_in' });
      // The locked attempt is refused before the address is looked up: no target.
      expect(rows.some((r) => (r.details as { reason?: string }).reason === 'locked')).toBe(true);
      expect(dump(rows)).not.toContain(email);

      // An unknown address is audited too, without a target and without the address.
      const unknown = uniqueEmail('unknown');
      const before = await db.adminAuditEvent.count({ where: { action: 'admin.auth.sign_in' } });
      await login(unknown, PASSWORD).expect(401);
      expect(await db.adminAuditEvent.count({ where: { action: 'admin.auth.sign_in' } })).toBe(
        before + 1,
      );
      expect(
        dump(await db.adminAuditEvent.findMany({ where: { action: 'admin.auth.sign_in' } })),
      ).not.toContain(unknown);
    });

    it('records MFA verification, recovery-code use, MFA lockout, regeneration and factor removal', async () => {
      const admin = await createAdmin('support_admin', 'mfa');
      const pre = await signIn(admin.email);
      await call('post', '/admin/mfa/verify', pre, {
        method: 'recovery_code',
        code: admin.recoveryCodes[0],
      }).expect(200);
      const pre2 = await signIn(admin.email);
      const totp = await call('post', '/admin/mfa/verify', pre2, {
        method: 'totp',
        code: await nextCode(admin.id, admin.secret),
      }).expect(200);
      const full = rotated(totp);
      await call('post', '/admin/mfa/recovery-codes', full, {}).expect(200);
      await call('delete', '/admin/mfa/totp', full).expect(409);
      const pre3 = await signIn(admin.email);
      for (let i = 0; i < 5; i++) {
        await call('post', '/admin/mfa/verify', pre3, { method: 'totp', code: '000000' }).expect(
          401,
        );
      }
      await call('post', '/admin/mfa/verify', pre3, { method: 'totp', code: '000000' }).expect(429);

      const t = await trail(admin.id);
      expect(t).toContain('admin.mfa.recovery_code_used:success');
      expect(t).toContain('admin.mfa.verify:success');
      expect(t).toContain('admin.mfa.recovery_codes_regenerated:success');
      expect(t).toContain('admin.mfa.totp_removed:refused');
      expect(t.filter((a) => a === 'admin.mfa.verify:refused')).toHaveLength(6);
      expect(t).toContain('admin.mfa.lockout:success');
      const used = await db.adminAuditEvent.findFirstOrThrow({
        where: { action: 'admin.mfa.recovery_code_used', targetAdminId: admin.id },
      });
      expect(used.details).toEqual({ method: 'recovery_code', purpose: 'sign_in', remaining: 9 });
      const removal = await db.adminAuditEvent.findFirstOrThrow({
        where: { action: 'admin.mfa.totp_removed', targetAdminId: admin.id },
      });
      expect(removal.details).toEqual({ reason: 'last_factor' });
      const rows = dump(await db.adminAuditEvent.findMany({ where: { targetAdminId: admin.id } }));
      for (const code of admin.recoveryCodes) expect(rows).not.toContain(code);
    });

    it('records step-up, management changes with before/after, and denials', async () => {
      const owner = await createAdmin('owner', 'mgmt-owner');
      const target = await createAdmin('support_admin', 'mgmt-target');
      // Step-up: one refusal, one success.
      await call('post', '/admin/auth/step-up', owner.session, { code: '000000' }).expect(401);
      const stepped = await call('post', '/admin/auth/step-up', owner.session, {
        code: await nextCode(owner.id, owner.secret),
      }).expect(200);
      const session = rotated(stepped);
      await call('put', `/admin/admins/${target.id}/role`, session, {
        role: 'billing_admin',
      }).expect(200);
      const change = await db.adminAuditEvent.findFirstOrThrow({
        where: { action: 'admin.admins.role_changed', targetAdminId: target.id },
      });
      expect(change).toMatchObject({
        outcome: 'success',
        actorAdminId: owner.id,
        before: { role: 'support_admin' },
        after: { role: 'billing_admin' },
      });
      expect(change.actorSessionId).not.toBeNull();
      expect(change.ipPrefix).toMatch(/^100\.65\.\d+\.0\/24$/);
      expect(change.requestId).not.toBeNull();
      await call('post', `/admin/admins/${target.id}/disable`, session).expect(200);
      const disabled = await db.adminAuditEvent.findFirstOrThrow({
        where: { action: 'admin.admins.disabled', targetAdminId: target.id },
      });
      expect(disabled.before).toEqual({ status: 'active' });
      expect(disabled.after).toEqual({ status: 'disabled' });
      const steps = (await trail(owner.id)).filter((a) => a.startsWith('admin.auth.step_up'));
      expect(steps).toEqual(['admin.auth.step_up:refused', 'admin.auth.step_up:success']);

      // Permission denial (role) and stale step-up denial are audited.
      const support = await createAdmin('support_admin', 'denied');
      await call('get', '/admin/audit-events', support.session).expect(403);
      const denied = await db.adminAuditEvent.findFirstOrThrow({
        where: { action: 'admin.access.denied', actorAdminId: support.id },
      });
      expect(denied).toMatchObject({ outcome: 'refused', actorType: 'admin' });
      expect(denied.details).toMatchObject({
        reason: 'role',
        permission: 'audit.read',
        role: 'support_admin',
        method: 'GET',
        route: '/api/v1/admin/audit-events',
      });
      await db.$executeRaw`
        UPDATE admin_sessions
           SET created_at = created_at - interval '30 minutes',
               mfa_verified_at = mfa_verified_at - interval '30 minutes',
               reauthenticated_at = reauthenticated_at - interval '30 minutes'
         WHERE token_hash = ${sha256(session.token)}`;
      await call('post', `/admin/admins/${target.id}/enable`, session).expect(403);
      const stale = await db.adminAuditEvent.findMany({
        where: { action: 'admin.access.denied', actorAdminId: owner.id },
      });
      expect(stale.map((r) => (r.details as { reason: string }).reason)).toEqual([
        'step_up_required',
      ]);
    });

    it('records enrolment with an invalid token as an anonymous refusal', async () => {
      const before = await db.adminAuditEvent.count({
        where: { action: 'admin.enrolment.started', outcome: 'refused' },
      });
      const bogus = 'A'.repeat(43);
      await http()
        .post('/api/v1/admin/enrolment/start')
        .set('X-Forwarded-For', freshIp())
        .send({ token: bogus, password: 'some long new password here' })
        .expect(401);
      const rows = await db.adminAuditEvent.findMany({
        where: { action: 'admin.enrolment.started', outcome: 'refused' },
      });
      expect(rows).toHaveLength(before + 1);
      expect(rows.at(-1)).toMatchObject({
        actorType: 'anonymous',
        details: { reason: 'invalid_token' },
      });
      expect(dump(rows)).not.toContain(bogus);
    });
  });

  describe('viewer: GET /api/v1/admin/audit-events', () => {
    it('filters by actor, action, outcome, target and date range, with cursor pagination', async () => {
      const owner = await createAdmin('owner', 'viewer');
      const other = await createAdmin('read_only_analyst', 'viewer-target');
      for (let i = 0; i < 3; i++) await signIn(other.email);

      const byTarget = await call(
        'get',
        `/admin/audit-events?targetType=admin_identity&targetId=${other.id}&action=admin.auth.sign_in&limit=2`,
        owner.session,
      ).expect(200);
      expect(byTarget.body.data).toHaveLength(2);
      expect(byTarget.body.page).toMatchObject({ hasMore: true, limit: 2 });
      const next = await call(
        'get',
        `/admin/audit-events?targetType=admin_identity&targetId=${other.id}&action=admin.auth.sign_in&limit=2&cursor=${byTarget.body.page.nextCursor}`,
        owner.session,
      ).expect(200);
      // createAdmin signed in once + 3 more: 4 sign-ins over two pages, newest first, no overlap.
      expect(next.body.data).toHaveLength(2);
      expect(next.body.page).toMatchObject({ hasMore: false, nextCursor: null });
      const ids = [...byTarget.body.data, ...next.body.data].map((e: { id: string }) => e.id);
      expect(new Set(ids).size).toBe(4);
      const times = [...byTarget.body.data, ...next.body.data].map((e: { occurredAt: string }) =>
        Date.parse(e.occurredAt),
      );
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      const first = byTarget.body.data[0];
      expect(first).toMatchObject({
        action: 'admin.auth.sign_in',
        outcome: 'success',
        actor: { type: 'admin', adminId: other.id },
        target: { type: 'admin_identity', id: other.id },
        chained: true,
      });
      expect(first.request.ipPrefix).toMatch(/\/24$/);

      const byActor = await call(
        'get',
        `/admin/audit-events?actorAdminId=${other.id}&outcome=success&limit=100`,
        owner.session,
      ).expect(200);
      expect(byActor.body.data.length).toBeGreaterThanOrEqual(6);
      expect(
        byActor.body.data.every(
          (e: { actor: { adminId: string }; outcome: string }) =>
            e.actor.adminId === other.id && e.outcome === 'success',
        ),
      ).toBe(true);

      const future = new Date(Date.now() + 3_600_000).toISOString();
      const none = await call(
        'get',
        `/admin/audit-events?actorAdminId=${other.id}&from=${encodeURIComponent(future)}`,
        owner.session,
      ).expect(200);
      expect(none.body.data).toEqual([]);
      const past = new Date(Date.now() - 3_600_000).toISOString();
      const now = new Date(Date.now() + 60_000).toISOString();
      const inRange = await call(
        'get',
        `/admin/audit-events?actorAdminId=${other.id}&from=${encodeURIComponent(past)}&to=${encodeURIComponent(now)}&limit=100`,
        owner.session,
      ).expect(200);
      expect(inRange.body.data.length).toBe(
        (await call('get', `/admin/audit-events?actorAdminId=${other.id}&limit=100`, owner.session))
          .body.data.length,
      );

      // Bad input.
      const badCursor = await call('get', '/admin/audit-events?cursor=nope!', owner.session).expect(
        400,
      );
      expect(badCursor.body.error.code).toBe('INVALID_CURSOR');
      for (const q of [
        'limit=0',
        'limit=101',
        'actorAdminId=not-a-uuid',
        'action=DROP%20TABLE',
        `targetId=${other.id}`,
        `from=${encodeURIComponent(now)}&to=${encodeURIComponent(past)}`,
        'unknown=1',
      ]) {
        const res = await call('get', `/admin/audit-events?${q}`, owner.session);
        expect({ q, status: res.status, code: res.body.error?.code }).toEqual({
          q,
          status: 400,
          code: 'VALIDATION_FAILED',
        });
      }
    });

    it('is readable by Owner and Super Admin only, after MFA, and never by a customer session', async () => {
      const superAdmin = await createAdmin('super_admin', 'reader');
      await call('get', '/admin/audit-events?limit=1', superAdmin.session).expect(200);
      for (const role of [
        'billing_admin',
        'support_admin',
        'content_admin',
        'read_only_analyst',
      ] as const) {
        const admin = await createAdmin(role, `reader-${role}`);
        const res = await call('get', '/admin/audit-events', admin.session).expect(403);
        expect(res.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
      }
      // Password-only session: MFA first.
      const pre = await signIn(superAdmin.email);
      const mfa = await call('get', '/admin/audit-events', pre).expect(403);
      expect(mfa.body.error.code).toBe('ADMIN_MFA_REQUIRED');
      // No session.
      await http().get('/api/v1/admin/audit-events').set('X-Forwarded-For', freshIp()).expect(401);
      // A customer session is not an admin session.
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
      const res = await http()
        .get('/api/v1/admin/audit-events')
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', `__Host-session=${token}`)
        .expect(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    });
  });

  describe('redaction guard', () => {
    it('never stores secret-looking keys or values', async () => {
      const marker = `redaction-${Date.now()}`;
      await recordAdminAudit(db, {
        action: 'admin.access.denied',
        outcome: 'refused',
        actor: { type: 'system' },
        target: { type: 'test_marker', id: marker },
        details: {
          reason: 'probe',
          password: 'hunter2 hunter2',
          enrolmentToken: 'abc',
          totpCode: '123456',
          apiKey: 'k',
          note: 'Q2xpZW50U2VjcmV0VmFsdWVUaGF0SXNMb25n',
          otp: '654321',
          code: '12345678',
          hint: '$argon2id$v=19$m=65536,t=3,p=4$abc$def',
          recovery: 'abcde-fghij-klmno-pqrst',
          ok: 'plain words stay',
        },
        before: { passwordHash: '$argon2id$v=19$x', role: 'support_admin' },
        after: { sessionToken: 'zzz', role: 'billing_admin' },
      });
      const row = await db.adminAuditEvent.findFirstOrThrow({ where: { targetId: marker } });
      expect(row.details).toEqual({
        reason: 'probe',
        password: REDACTED,
        enrolmentToken: REDACTED,
        totpCode: REDACTED,
        apiKey: REDACTED,
        note: REDACTED,
        otp: REDACTED,
        code: REDACTED,
        hint: REDACTED,
        recovery: REDACTED,
        ok: 'plain words stay',
      });
      expect(row.before).toEqual({ passwordHash: REDACTED, role: 'support_admin' });
      expect(row.after).toEqual({ sessionToken: REDACTED, role: 'billing_admin' });
      expect(row.requestId).toBeNull(); // outside a request: no context
    });
  });

  describe('database guards', () => {
    it('keeps the log append-only', async () => {
      const row = await db.adminAuditEvent.findFirstOrThrow({ orderBy: { seq: 'desc' } });
      await expect(
        db.adminAuditEvent.update({ where: { id: row.id }, data: { outcome: 'refused' } }),
      ).rejects.toThrow();
      await expect(db.adminAuditEvent.delete({ where: { id: row.id } })).rejects.toThrow();
      await expect(db.adminAuditEvent.deleteMany({})).rejects.toThrow();
      await expect(db.$executeRawUnsafe('TRUNCATE "admin_audit_events"')).rejects.toThrow();
      expect(await db.adminAuditEvent.count({ where: { id: row.id } })).toBe(1);
    });

    it('chains every new record and verifies the chain, also under concurrency', async () => {
      await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          audit.record({
            action: 'admin.access.denied',
            outcome: 'refused',
            actor: { type: 'system' },
            target: { type: 'test_chain', id: `c${i}` },
          }),
        ),
      );
      const rows = await db.adminAuditEvent.findMany({
        where: { hash: { not: null } },
        orderBy: { seq: 'asc' },
        select: { seq: true, prevHash: true, hash: true },
      });
      expect(rows.length).toBeGreaterThanOrEqual(12);
      for (let i = 1; i < rows.length; i++) {
        expect(Buffer.from(rows[i]!.prevHash!).equals(Buffer.from(rows[i - 1]!.hash!))).toBe(true);
      }
      expect(await audit.chainBreak()).toBeNull();
      // A writer cannot choose its own links.
      const forged = await db.adminAuditEvent.create({
        data: {
          action: 'admin.access.denied',
          outcome: 'refused',
          actorType: 'system',
          prevHash: new Uint8Array(32),
          hash: new Uint8Array(32),
          seq: 1n,
        },
      });
      expect(Buffer.from(forged.hash!).equals(Buffer.alloc(32))).toBe(false);
      expect(forged.seq).toBeGreaterThan(1n);
      expect(await audit.chainBreak()).toBeNull();
    });

    it('detects a record changed behind the trigger (tamper evidence)', async () => {
      await audit.record({
        action: 'admin.access.denied',
        outcome: 'refused',
        actor: { type: 'system' },
        target: { type: 'test_tamper', id: 'victim' },
        details: { reason: 'original' },
      });
      const victim = await db.adminAuditEvent.findFirstOrThrow({
        where: { targetType: 'test_tamper' },
        orderBy: { seq: 'desc' },
      });
      // Only a database owner can do this; it is rolled back.
      const broken = await db
        .$transaction(async (tx) => {
          await tx.$executeRawUnsafe(
            'ALTER TABLE "admin_audit_events" DISABLE TRIGGER "admin_audit_events_append_only_row"',
          );
          await tx.$executeRaw`UPDATE admin_audit_events SET details = '{"reason":"forged"}' WHERE id = ${victim.id}::uuid`;
          const [r] = await tx.$queryRaw<{ seq: bigint | null }[]>`
            SELECT admin_audit_events_chain_break() AS seq`;
          throw Object.assign(new Error('rollback'), { seq: r?.seq ?? null });
        })
        .catch((error: { seq?: bigint | null }) => error.seq);
      expect(broken).toBe(victim.seq);
      expect(await audit.chainBreak()).toBeNull();
      expect(
        (await db.adminAuditEvent.findUniqueOrThrow({ where: { id: victim.id } })).details,
      ).toEqual({ reason: 'original' });
    });

    it('refuses writes outside READ COMMITTED and enforces the new CHECKs', async () => {
      await expect(
        db.$transaction(async (tx) => {
          await tx.$executeRawUnsafe('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
          await recordAdminAudit(tx, {
            action: 'admin.access.denied',
            outcome: 'refused',
            actor: { type: 'system' },
          });
        }),
      ).rejects.toThrow(/READ COMMITTED/);
      const base = { action: 'admin.access.denied', outcome: 'refused' } as const;
      for (const data of [
        { ...base, actorType: 'anonymous', actorLabel: 'someone' },
        { ...base, actorType: 'system', actorSessionId: '0190a000-0000-7000-8000-00000000abcd' },
        { ...base, actorType: 'system', targetType: 'admin_identity' },
        { ...base, actorType: 'system', ipPrefix: '203.0.113.77' },
        { ...base, actorType: 'system', userAgent: 'x'.repeat(257) },
        { ...base, actorType: 'system', before: [] as unknown as object },
      ]) {
        await expect(db.adminAuditEvent.create({ data })).rejects.toThrow();
      }
    });
  });
});
