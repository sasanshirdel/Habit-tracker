import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P10-07 part 1, ADR-0094): admin user management through the whole app on a
// real PostgreSQL and Redis — exact-match directory with masked e-mail (full only with
// `users.email.read`), account metadata only (no content fields), audited searches and profile
// reads (also the billing lookup), suspend / restore / forced sign-out with reason, step-up,
// idempotent repeats and audit before / after; a suspended account cannot sign in (403
// ACCOUNT_SUSPENDED after the right password only) and its sessions answer 401; permission
// refusals per role; a customer session never reaches the admin API.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const CUSTOMER_PASSWORD = 'correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5b).toString('base64');
const FAKE_SECRET = `admin-users-int-secret-${randomUUID()}`;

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

describe('admin user management (real PostgreSQL + Redis)', () => {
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
    const email = `users.${role}.${Date.now()}.${++seq}@example.test`;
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
    const email = `users.customer.${label}.${Date.now()}.${++seq}@example.test`;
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
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}adminusers`;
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
      'content_admin',
      'read_only_analyst',
    ] as const) {
      admins.set(role, await createAdmin(role));
    }
  }, 120_000);

  afterAll(async () => {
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

  const body = (over: Record<string, unknown> = {}) => ({
    reason: 'Abuse report from support ticket',
    requestKey: randomUUID(),
    ...over,
  });

  function signIn(email: string, password = CUSTOMER_PASSWORD) {
    return http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password });
  }

  async function secondSession(who: Customer): Promise<Customer> {
    const res = await signIn(who.email).expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    return { ...who, cookie, csrf: res.body.csrfToken as string };
  }

  const audits = (action: string, targetId: string) =>
    db.adminAuditEvent.findMany({ where: { action, targetId }, orderBy: { seq: 'asc' } });

  it('a customer session never reaches the admin user API (401)', async () => {
    const who = await signedUp('customer-401');
    for (const [method, path] of [
      ['get', '/admin/users'],
      ['get', `/admin/users/${who.id}`],
      ['post', `/admin/users/${who.id}/suspend`],
      ['post', `/admin/users/${who.id}/restore`],
      ['post', `/admin/users/${who.id}/sign-out`],
    ] as const) {
      const agent = http();
      const res = await agent[method](`/api/v1${path}`)
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', who.cookie)
        .set('X-CSRF-Token', who.csrf)
        .send(method === 'post' ? body() : undefined);
      expect({ path, status: res.status, code: res.body?.error?.code }).toEqual({
        path,
        status: 401,
        code: 'UNAUTHENTICATED',
      });
    }
    const user = await db.user.findUniqueOrThrow({ where: { id: who.id } });
    expect(user.suspendedAt).toBeNull();
    await customer('get', '/auth/session', who).expect(200);
  });

  it('refuses each role without the permission (403) and audits the refusal', async () => {
    const who = await signedUp('roles');
    for (const role of ['content_admin', 'read_only_analyst'] as const) {
      for (const path of ['/admin/users', `/admin/users/${who.id}`]) {
        const res = await admin('get', path, as(role).session).expect(403);
        expect(res.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
      }
    }
    for (const role of ['billing_admin', 'content_admin', 'read_only_analyst'] as const) {
      for (const action of ['suspend', 'restore', 'sign-out']) {
        const res = await admin('post', `/admin/users/${who.id}/${action}`, as(role).session)
          .send(body())
          .expect(403);
        expect(res.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
      }
    }
    // Billing Admin may read the directory (users.read) but not change an account.
    await admin('get', `/admin/users/${who.id}`, as('billing_admin').session).expect(200);
    expect((await db.user.findUniqueOrThrow({ where: { id: who.id } })).suspendedAt).toBeNull();
    const denied = await db.adminAuditEvent.count({
      where: { action: 'admin.access.denied', actorAdminId: as('read_only_analyst').id },
    });
    expect(denied).toBeGreaterThan(0);
  });

  it('finds an account by exact id or e-mail only; masks the e-mail without users.email.read', async () => {
    const who = await signedUp('search');
    const support = as('support_admin').session;
    const byEmail = await admin('get', '/admin/users', support)
      .query({ q: who.email.toUpperCase() })
      .expect(200);
    expect(byEmail.body.items).toHaveLength(1);
    const item = byEmail.body.items[0];
    // Account metadata only: exactly these keys, never content, a hash or a token.
    expect(Object.keys(item).sort()).toEqual(
      [
        'createdAt',
        'email',
        'emailMasked',
        'emailVerified',
        'id',
        'lastActiveOn',
        'locale',
        'plan',
        'status',
      ].sort(),
    );
    expect(item).toMatchObject({
      id: who.id,
      emailMasked: true,
      emailVerified: false,
      status: 'active',
      locale: 'fa',
      plan: null,
      lastActiveOn: new Date().toISOString().slice(0, 10),
    });
    expect(item.email).toBe(`u***@e***.test`);
    expect(JSON.stringify(byEmail.body)).not.toContain(who.email);

    const byId = await admin('get', '/admin/users', as('owner').session)
      .query({ q: who.id.toUpperCase() })
      .expect(200);
    expect(byId.body.items).toEqual([{ ...item, email: who.email, emailMasked: false }]);

    // No prefix / partial search: a part of the address matches nothing, a bare word is refused.
    const prefix = await admin('get', '/admin/users', support)
      .query({ q: who.email.slice(0, 20) + '@' })
      .expect(200);
    expect(prefix.body.items).toEqual([]);
    const word = await admin('get', '/admin/users', support).query({ q: 'users' }).expect(400);
    expect(word.body.error.code).toBe('VALIDATION_FAILED');

    // Audited: how, the result count, the account found — never the address searched.
    const [searched] = await audits('admin.users.searched', who.id);
    expect(searched).toMatchObject({
      outcome: 'success',
      actorAdminId: as('support_admin').id,
      targetType: 'user',
    });
    expect(searched!.details).toMatchObject({
      by: 'email',
      results: 1,
      actorRole: 'support_admin',
    });
    const stored = await db.adminAuditEvent.findMany({
      where: { action: 'admin.users.searched', occurredAt: { gte: new Date(Date.now() - 60_000) } },
      select: { details: true, before: true, after: true, targetId: true },
    });
    expect(JSON.stringify(stored)).not.toContain(who.email);
  });

  it('lists the newest accounts page by page and filters by status', async () => {
    const first = await signedUp('list-a');
    const second = await signedUp('list-b');
    const page = await admin('get', '/admin/users', as('support_admin').session)
      .query({ limit: 1 })
      .expect(200);
    expect(page.body.items).toHaveLength(1);
    expect(page.body.nextCursor).toEqual(expect.any(String));
    const next = await admin('get', '/admin/users', as('support_admin').session)
      .query({ limit: 1, cursor: page.body.nextCursor })
      .expect(200);
    expect(next.body.items[0].id < page.body.items[0].id).toBe(true);
    const newest = await admin('get', '/admin/users', as('support_admin').session)
      .query({ limit: 100 })
      .expect(200);
    expect(newest.body.items.map((u: { id: string }) => u.id)).toContain(second.id);
    await db.user.update({ where: { id: first.id }, data: { suspendedAt: new Date() } });
    const suspended = await admin('get', '/admin/users', as('support_admin').session)
      .query({ status: 'suspended', limit: 100 })
      .expect(200);
    const ids = suspended.body.items.map((u: { id: string; status: string }) => u.id);
    expect(ids).toContain(first.id);
    expect(ids).not.toContain(second.id);
    for (const u of suspended.body.items) expect(u.status).toBe('suspended');
    await db.user.update({ where: { id: first.id }, data: { suspendedAt: null } });
  });

  it('a profile read is audited; an unknown or soft-deleted account is 404', async () => {
    const who = await signedUp('detail');
    const res = await admin('get', `/admin/users/${who.id}`, as('support_admin').session).expect(
      200,
    );
    expect(res.body).toMatchObject({
      id: who.id,
      status: 'active',
      suspendedAt: null,
      activeSessions: 1,
      emailMasked: true,
    });
    const viewed = await audits('admin.users.viewed', who.id);
    expect(viewed).toHaveLength(1);
    expect(viewed[0]).toMatchObject({ actorAdminId: as('support_admin').id, targetType: 'user' });
    expect(viewed[0]!.details).toMatchObject({ via: 'directory' });

    await admin(
      'get',
      '/admin/users/0190a000-0000-7000-8000-00000000dead',
      as('owner').session,
    ).expect(404);
    await db.user.update({ where: { id: who.id }, data: { deletedAt: new Date() } });
    await admin('get', `/admin/users/${who.id}`, as('owner').session).expect(404);
    await admin('post', `/admin/users/${who.id}/suspend`, as('owner').session)
      .send(body())
      .expect(404);
    expect((await db.user.findUniqueOrThrow({ where: { id: who.id } })).suspendedAt).toBeNull();
  });

  it('the billing lookup is audited as a profile read too', async () => {
    const who = await signedUp('billing-lookup');
    await admin('get', '/admin/billing/users/lookup', as('billing_admin').session)
      .query({ email: who.email })
      .expect(200);
    const viewed = await audits('admin.users.viewed', who.id);
    expect(viewed).toHaveLength(1);
    expect(viewed[0]).toMatchObject({ actorAdminId: as('billing_admin').id });
    expect(viewed[0]!.details).toMatchObject({ via: 'billing', actorRole: 'billing_admin' });
  });

  it('suspend needs a fresh step-up and a reason; revokes every session; sign-in refused; idempotent', async () => {
    const who = await signedUp('suspend');
    const other = await secondSession(who);
    const path = `/admin/users/${who.id}/suspend`;

    const stale = await createAdmin('support_admin');
    await staleStepUp(stale.session);
    const refused = await admin('post', path, stale.session).send(body()).expect(403);
    expect(refused.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
    await admin('post', path, as('support_admin').session)
      .send({ requestKey: randomUUID() })
      .expect(400);
    expect((await db.user.findUniqueOrThrow({ where: { id: who.id } })).suspendedAt).toBeNull();
    await customer('get', '/auth/session', who).expect(200);

    const requestKey = randomUUID();
    const res = await admin('post', path, as('support_admin').session)
      .send(body({ requestKey }))
      .expect(200);
    expect(res.body).toMatchObject({
      changed: true,
      user: { id: who.id, status: 'suspended', activeSessions: 0 },
    });
    expect(res.body.user.suspendedAt).toEqual(expect.any(String));

    // Every customer session ends at once (401), revoked with the admin reason.
    for (const s of [who, other]) {
      const r = await customer('get', '/auth/session', s).expect(401);
      expect(r.body.error.code).toBe('UNAUTHENTICATED');
    }
    const sessions = await db.userSession.findMany({ where: { userId: who.id } });
    expect(sessions.length).toBeGreaterThanOrEqual(2);
    for (const s of sessions) expect(s.revokedReason).toBe('admin_suspended');

    // Sign-in: right password → 403 ACCOUNT_SUSPENDED, no session; wrong password → the usual 401.
    const blocked = await signIn(who.email).expect(403);
    expect(blocked.body.error.code).toBe('ACCOUNT_SUSPENDED');
    expect(blocked.headers['set-cookie']).toBeUndefined();
    const wrong = await signIn(who.email, 'not the password at all').expect(401);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(await db.userSession.count({ where: { userId: who.id, revokedAt: null } })).toBe(0);

    // Audited once with before / after, reason and request key, in the same transaction.
    const records = await audits('admin.users.suspended', who.id);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      outcome: 'success',
      actorAdminId: as('support_admin').id,
      targetType: 'user',
      before: { status: 'active', activeSessions: 2 },
      after: { status: 'suspended', activeSessions: 0 },
    });
    expect(records[0]!.details).toMatchObject({
      reason: 'Abuse report from support ticket',
      attemptId: requestKey,
      sessionsRevoked: 2,
      actorRole: 'support_admin',
    });

    // A repeat (same or new key) changes nothing and writes nothing.
    for (const key of [requestKey, randomUUID()]) {
      const again = await admin('post', path, as('support_admin').session)
        .send(body({ requestKey: key }))
        .expect(200);
      expect(again.body).toMatchObject({ changed: false, user: { status: 'suspended' } });
    }
    expect(await audits('admin.users.suspended', who.id)).toHaveLength(1);

    // Restore: sign-in works again; the old sessions stay revoked.
    const restored = await admin('post', `/admin/users/${who.id}/restore`, as('owner').session)
      .send(body({ reason: 'Ticket resolved, appeal accepted' }))
      .expect(200);
    expect(restored.body).toMatchObject({
      changed: true,
      user: { status: 'active', suspendedAt: null, email: who.email, emailMasked: false },
    });
    await customer('get', '/auth/session', who).expect(401);
    await signIn(who.email).expect(200);
    const restoreAudit = await audits('admin.users.restored', who.id);
    expect(restoreAudit).toHaveLength(1);
    expect(restoreAudit[0]).toMatchObject({
      before: { status: 'suspended' },
      after: { status: 'active' },
    });
    const noop = await admin('post', `/admin/users/${who.id}/restore`, as('owner').session)
      .send(body())
      .expect(200);
    expect(noop.body.changed).toBe(false);
    expect(await audits('admin.users.restored', who.id)).toHaveLength(1);
  });

  it('forced sign-out ends every session, audited; nothing open → nothing written', async () => {
    const who = await signedUp('sign-out');
    const other = await secondSession(who);
    const path = `/admin/users/${who.id}/sign-out`;
    const stale = await createAdmin('support_admin');
    await staleStepUp(stale.session);
    expect(
      (await admin('post', path, stale.session).send(body()).expect(403)).body.error.code,
    ).toBe('ADMIN_STEP_UP_REQUIRED');
    await customer('get', '/auth/session', who).expect(200);

    const res = await admin('post', path, as('super_admin').session).send(body()).expect(200);
    expect(res.body).toMatchObject({
      changed: true,
      user: { status: 'active', activeSessions: 0 },
    });
    for (const s of [who, other]) await customer('get', '/auth/session', s).expect(401);
    for (const s of await db.userSession.findMany({ where: { userId: who.id } }))
      expect(s.revokedReason).toBe('admin_signed_out');
    const records = await audits('admin.users.signed_out', who.id);
    expect(records).toHaveLength(1);
    expect(records[0]!.details).toMatchObject({ sessionsRevoked: 2 });
    expect(records[0]).toMatchObject({
      before: { activeSessions: 2 },
      after: { activeSessions: 0 },
    });

    const again = await admin('post', path, as('super_admin').session).send(body()).expect(200);
    expect(again.body.changed).toBe(false);
    expect(await audits('admin.users.signed_out', who.id)).toHaveLength(1);
    // The account itself is untouched: the user signs in again.
    await signIn(who.email).expect(200);
  });

  it('concurrent suspends change the account once and write one audit record', async () => {
    const who = await signedUp('concurrent');
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        admin('post', `/admin/users/${who.id}/suspend`, as('owner').session).send(body()),
      ),
    );
    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(results.filter((r) => r.body.changed === true)).toHaveLength(1);
    expect(await audits('admin.users.suspended', who.id)).toHaveLength(1);
  });
});
