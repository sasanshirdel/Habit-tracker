import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { Get, Module, Post, type INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { AdminSelfService, CurrentAdmin, type AdminPrincipal } from '../src/common/auth/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { AdminController } from '../src/modules/admin/admin-controller.decorator.js';
import { adminCsrfTokenFor } from '../src/modules/admin/admin-session-cookie.js';
import { csrfTokenFor } from '../src/modules/identity/csrf-token.js';
import { waitForRedisReady } from './integration/app-readiness.js';

// Integration (backlog P10-01, ADR-0083): the separate administrative identity through the real
// app (`createApp` + AppModule, plus one probe controller with the default MFA level) on a real
// PostgreSQL and Redis. Covers cross-domain authorization both ways, the MFA seam, idle /
// absolute / MFA-pending timeouts, sign-out, rate limits and enumeration-safe errors.
//
// Admins are created directly in the database: there is deliberately no HTTP route (nor seed) that
// creates one (P10-02 adds the operator CLI). TRUST_PROXY=1 gives each scenario its own client
// address; every address and email is unique, since integration files share one database.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const IDLE_MINUTES = 10;
const ABSOLUTE_MINUTES = 60;
const MIN = 60_000;

let seq = 0;
const uniqueEmail = (label: string) => `adm.${label}.${Date.now()}.${++seq}@example.test`;
let ipSeq = 0;
/** A fresh client address (TEST-NET-3) for one scenario. */
const freshIp = () => `203.0.113.${++ipSeq}`;
const sha256 = (token: string) => new Uint8Array(createHash('sha256').update(token).digest());

/** A route at the default admin level (MFA required), to exercise the MFA gate. */
// Deny by default (P10-04): even a probe declares what it needs.
@AdminSelfService()
@AdminController('probe')
class AdminProbeController {
  @Get('whoami')
  whoami(@CurrentAdmin() admin: AdminPrincipal): { adminId: string; mfaVerified: boolean } {
    return { adminId: admin.adminId, mfaVerified: admin.mfaVerified };
  }

  @Post('action')
  action(@CurrentAdmin() admin: AdminPrincipal): { adminId: string } {
    return { adminId: admin.adminId };
  }
}

function cookieFrom(setCookie: string[] | string | undefined, name: string): string | undefined {
  for (const header of Array.isArray(setCookie) ? setCookie : [setCookie ?? '']) {
    const match = new RegExp(`^${name}=([A-Za-z0-9_-]*);`).exec(header);
    if (match) return match[1];
  }
  return undefined;
}

describe('administrative identity (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  const http = () => request(app.getHttpServer());

  async function createAdmin(
    label: string,
    options: { status?: 'pending' | 'active' | 'disabled'; password?: string | null } = {},
  ): Promise<{ id: string; email: string }> {
    const email = uniqueEmail(label);
    const password = options.password === undefined ? PASSWORD : options.password;
    const admin = await db.adminIdentity.create({
      data: {
        email,
        role: 'owner',
        status: options.status ?? 'active',
        passwordHash: password === null ? null : await hashPassword(password),
      },
      select: { id: true },
    });
    return { id: admin.id, email };
  }

  function adminLogin(email: string, password = PASSWORD, ip = freshIp()) {
    return http()
      .post('/api/v1/admin/auth/login')
      .set('X-Forwarded-For', ip)
      .send({ email, password });
  }

  /** Signs an admin in; returns the cookie token and the admin CSRF token. */
  async function adminSession(email: string): Promise<{ token: string; csrf: string }> {
    const res = await adminLogin(email).expect(200);
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no admin cookie');
    expect(res.body.csrfToken).toBe(adminCsrfTokenFor(token));
    return { token, csrf: res.body.csrfToken as string };
  }

  async function verifyMfaInDb(token: string): Promise<void> {
    // Stand-in for P10-03's MFA step, which does not exist yet.
    await db.adminSession.update({
      where: { tokenHash: sha256(token) },
      data: { mfaVerifiedAt: new Date() },
    });
  }

  /** A customer account with a live session (registered and signed in over HTTP). */
  async function customerSession(email: string): Promise<{ token: string; csrf: string }> {
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .send({ email, password: PASSWORD, locale: 'en', timezone: 'UTC' })
      .expect(202);
    const res = await http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', freshIp())
      .send({ email, password: PASSWORD })
      .expect(200);
    const token = cookieFrom(res.headers['set-cookie'], '__Host-session');
    if (!token) throw new Error('no customer cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  const adminCookie = (token: string) => `__Host-admin_session=${token}`;
  const customerCookie = (token: string) => `__Host-session=${token}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}admin`;
    process.env.TRUST_PROXY = '1';
    process.env.CORS_ORIGINS = WEB_ORIGIN;
    process.env.ADMIN_CORS_ORIGINS = ADMIN_ORIGIN;
    process.env.ADMIN_SESSION_IDLE_TIMEOUT_MINUTES = String(IDLE_MINUTES);
    process.env.ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES = String(ABSOLUTE_MINUTES);
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    @Module({ imports: [AppModule], controllers: [AdminProbeController] })
    class AdminProbeModule {}
    app = await createApp(AdminProbeModule, {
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
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    for (const key of [
      'TRUST_PROXY',
      'CORS_ORIGINS',
      'ADMIN_CORS_ORIGINS',
      'ADMIN_SESSION_IDLE_TIMEOUT_MINUTES',
      'ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES',
    ])
      delete process.env[key];
  });

  describe('sign-in', () => {
    it('opens a password-only session: Strict host-only cookie, hashed token, MFA still required', async () => {
      const { id, email } = await createAdmin('login');
      const before = Date.now();
      const res = await adminLogin(email.toUpperCase()).expect(200);
      const header = (res.headers['set-cookie'] as unknown as string[])[0]!;
      expect(header).toMatch(
        /^__Host-admin_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=(29\d|300); HttpOnly; Secure; SameSite=Strict$/,
      );
      expect(header).not.toMatch(/Domain=/i);
      expect(res.headers['set-cookie']).toHaveLength(1);
      const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session')!;
      expect(res.body).toEqual({
        mfaRequired: true,
        expiresAt: expect.any(String),
        csrfToken: adminCsrfTokenFor(token),
      });
      // A password-only session ends 5 minutes after sign-in.
      const expiresAt = Date.parse(res.body.expiresAt as string);
      expect(expiresAt - before).toBeGreaterThan(4.9 * MIN);
      expect(expiresAt - before).toBeLessThanOrEqual(5 * MIN + 5_000);

      const rows = await db.adminSession.findMany({ where: { adminId: id } });
      expect(rows).toHaveLength(1);
      expect(Buffer.from(rows[0]!.tokenHash)).toEqual(Buffer.from(sha256(token)));
      expect(rows[0]!.mfaVerifiedAt).toBeNull();
      // Absolute end as configured (60 min); never more than the database's 12 h ceiling.
      expect(rows[0]!.expiresAt.getTime() - rows[0]!.createdAt.getTime()).toBe(
        ABSOLUTE_MINUTES * MIN,
      );
      // No customer session or account was touched.
      expect(await db.user.count({ where: { email } })).toBe(0);
    });

    it('answers every failure with the same 401 INVALID_CREDENTIALS (no enumeration)', async () => {
      const active = await createAdmin('enum-active');
      const pending = await createAdmin('enum-pending', { status: 'pending', password: null });
      const pendingWithPassword = await createAdmin('enum-pending-pw', { status: 'pending' });
      const disabled = await createAdmin('enum-disabled', { status: 'disabled' });
      const customerEmail = uniqueEmail('enum-customer');
      await customerSession(customerEmail);
      const attempts = [
        adminLogin(uniqueEmail('enum-unknown')),
        adminLogin(active.email, 'not the password'),
        adminLogin(pending.email),
        adminLogin(pendingWithPassword.email),
        adminLogin(disabled.email),
        // A customer's own correct credentials are not admin credentials.
        adminLogin(customerEmail),
      ];
      const bodies: unknown[] = [];
      for (const attempt of attempts) {
        const res = await attempt.expect(401);
        expect(res.headers['set-cookie']).toBeUndefined();
        const { requestId, ...rest } = res.body.error as { requestId: string };
        expect(requestId).toEqual(expect.any(String));
        bodies.push(rest);
      }
      for (const body of bodies) {
        expect(body).toEqual({
          code: 'INVALID_CREDENTIALS',
          message: 'Invalid email or password.',
        });
      }
      expect(
        await db.adminSession.count({
          where: { adminId: { in: [active.id, pending.id, disabled.id] } },
        }),
      ).toBe(0);
    });

    it('takes comparable time for an unknown address and a wrong password (dummy hash)', async () => {
      const { email } = await createAdmin('timing');
      const time = async (address: string) => {
        const start = process.hrtime.bigint();
        await adminLogin(address, 'not the password').expect(401);
        return Number(process.hrtime.bigint() - start) / 1e6;
      };
      const known: number[] = [];
      const unknown: number[] = [];
      for (let i = 0; i < 4; i++) {
        known.push(await time(email));
        unknown.push(await time(uniqueEmail('timing-unknown')));
      }
      const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
      const ratio = median(unknown) / median(known);
      expect(ratio).toBeGreaterThan(0.5);
      expect(ratio).toBeLessThan(2);
    });

    it('validates the body strictly and creates nothing over HTTP', async () => {
      await http()
        .post('/api/v1/admin/auth/login')
        .set('X-Forwarded-For', freshIp())
        .send({ email: uniqueEmail('strict'), password: PASSWORD, role: 'owner' })
        .expect(400);
      for (const path of ['register', 'signup', 'identities', 'bootstrap']) {
        await http().post(`/api/v1/admin/auth/${path}`).send({}).expect(404);
      }
    });

    it('rotates an admin session presented at sign-in (fixation)', async () => {
      const { email } = await createAdmin('rotate');
      const first = await adminSession(email);
      const res = await adminLogin(email).set('Cookie', adminCookie(first.token)).expect(200);
      const second = cookieFrom(res.headers['set-cookie'], '__Host-admin_session')!;
      expect(second).not.toBe(first.token);
      const old = await db.adminSession.findUniqueOrThrow({
        where: { tokenHash: sha256(first.token) },
      });
      expect(old.revokedReason).toBe('rotated');
      await http()
        .get('/api/v1/admin/auth/session')
        .set('Cookie', adminCookie(first.token))
        .expect(401);
      await http().get('/api/v1/admin/auth/session').set('Cookie', adminCookie(second)).expect(200);
    });
  });

  describe('cross-domain authorization', () => {
    it('a customer session cannot reach the admin API', async () => {
      const customer = await customerSession(uniqueEmail('cross-customer'));
      // The real customer cookie on admin routes: no admin session.
      for (const req of [
        http().get('/api/v1/admin/auth/session'),
        http().get('/api/v1/admin/probe/whoami'),
        http().post('/api/v1/admin/probe/action').set('X-CSRF-Token', customer.csrf),
      ]) {
        const res = await req.set('Cookie', customerCookie(customer.token)).expect(401);
        expect(res.body.error.code).toBe('UNAUTHENTICATED');
      }
      // The customer token presented under the admin cookie name: unknown to the admin table.
      for (const req of [
        http().get('/api/v1/admin/auth/session'),
        http().get('/api/v1/admin/probe/whoami'),
      ]) {
        const res = await req.set('Cookie', adminCookie(customer.token)).expect(401);
        expect(res.body.error.code).toBe('UNAUTHENTICATED');
        // …and the dead admin cookie is cleared, never the customer's.
        expect(res.headers['set-cookie']?.[0]).toMatch(
          /^__Host-admin_session=; Path=\/; Max-Age=0;/,
        );
      }
      // The customer session itself still works.
      await http()
        .get('/api/v1/auth/session')
        .set('Cookie', customerCookie(customer.token))
        .expect(200);
    });

    it('an admin session (even MFA-verified) cannot reach the customer API', async () => {
      const { email } = await createAdmin('cross-admin');
      const admin = await adminSession(email);
      await verifyMfaInDb(admin.token);
      await http()
        .get('/api/v1/admin/probe/whoami')
        .set('Cookie', adminCookie(admin.token))
        .expect(200);
      for (const path of ['/api/v1/auth/session', '/api/v1/account/profile', '/api/v1/habits']) {
        // The admin cookie on customer routes.
        const res = await http().get(path).set('Cookie', adminCookie(admin.token)).expect(401);
        expect(res.body.error.code).toBe('UNAUTHENTICATED');
        expect(res.headers['set-cookie']).toBeUndefined();
        // The admin token under the customer cookie name: unknown to the customer table.
        await http().get(path).set('Cookie', customerCookie(admin.token)).expect(401);
      }
      // A customer route that writes, with the admin token in both places: still refused.
      await http()
        .post('/api/v1/auth/logout-everywhere')
        .set('Cookie', `${adminCookie(admin.token)}; ${customerCookie(admin.token)}`)
        .set('X-CSRF-Token', csrfTokenFor(admin.token))
        .expect(401);
    });

    it('a customer with the same address as an admin is a different principal', async () => {
      const { email } = await createAdmin('same-address');
      const customer = await customerSession(email);
      const admin = await adminSession(email);
      await verifyMfaInDb(admin.token);
      // Both cookies at once: each domain reads only its own.
      const both = `${customerCookie(customer.token)}; ${adminCookie(admin.token)}`;
      const asCustomer = await http().get('/api/v1/auth/session').set('Cookie', both).expect(200);
      const asAdmin = await http()
        .get('/api/v1/admin/auth/session')
        .set('Cookie', both)
        .expect(200);
      expect(asCustomer.body.user.id).not.toBe(asAdmin.body.admin.id);
      expect(asAdmin.body.admin).toEqual({ id: expect.any(String), email, role: 'owner' });
      // Signing out of one domain leaves the other.
      await http()
        .post('/api/v1/auth/logout')
        .set('Cookie', both)
        .set('X-CSRF-Token', customer.csrf)
        .expect(204);
      await http()
        .get('/api/v1/admin/auth/session')
        .set('Cookie', adminCookie(admin.token))
        .expect(200);
    });

    it('CSRF tokens and origins do not cross domains', async () => {
      const { email } = await createAdmin('csrf');
      const admin = await adminSession(email);
      await verifyMfaInDb(admin.token);
      const action = () =>
        http().post('/api/v1/admin/probe/action').set('Cookie', adminCookie(admin.token));
      // Missing, customer-style (same secret, customer construction) and foreign tokens.
      for (const token of [undefined, csrfTokenFor(admin.token), 'g'.repeat(43)]) {
        let req = action();
        if (token) req = req.set('X-CSRF-Token', token);
        const res = await req.expect(403);
        expect(res.body.error.code).toBe('CSRF_FAILED');
      }
      await action().set('X-CSRF-Token', admin.csrf).expect(201);
      await action().set('X-CSRF-Token', admin.csrf).set('Origin', ADMIN_ORIGIN).expect(201);
      // The customer web origin is not an admin origin — not even for a GET.
      for (const req of [
        action().set('X-CSRF-Token', admin.csrf).set('Origin', WEB_ORIGIN),
        http()
          .get('/api/v1/admin/probe/whoami')
          .set('Cookie', adminCookie(admin.token))
          .set('Origin', WEB_ORIGIN),
        adminLogin(email).set('Origin', WEB_ORIGIN),
        adminLogin(email).set('Sec-Fetch-Site', 'cross-site'),
      ]) {
        const res = await req.expect(403);
        expect(res.body.error.code).toBe('CSRF_FAILED');
      }
      // And the admin origin is not a customer origin.
      const res = await http()
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', freshIp())
        .set('Origin', ADMIN_ORIGIN)
        .send({ email, password: PASSWORD })
        .expect(403);
      expect(res.body.error.code).toBe('CSRF_FAILED');
    });

    it('CORS: the admin origin may call only the admin API, the web origin only the customer API', async () => {
      const preflight = (path: string, origin: string) =>
        http()
          .options(path)
          .set('Origin', origin)
          .set('Access-Control-Request-Method', 'POST')
          .set('Access-Control-Request-Headers', 'content-type,x-csrf-token');
      const admin = await preflight('/api/v1/admin/auth/login', ADMIN_ORIGIN).expect(204);
      expect(admin.headers['access-control-allow-origin']).toBe(ADMIN_ORIGIN);
      expect(admin.headers['access-control-allow-credentials']).toBe('true');
      const webOnAdmin = await preflight('/api/v1/admin/auth/login', WEB_ORIGIN);
      expect(webOnAdmin.headers['access-control-allow-origin']).toBeUndefined();
      const adminOnWeb = await preflight('/api/v1/auth/login', ADMIN_ORIGIN);
      expect(adminOnWeb.headers['access-control-allow-origin']).toBeUndefined();
      const web = await preflight('/api/v1/auth/login', WEB_ORIGIN).expect(204);
      expect(web.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    });
  });

  describe('MFA seam (P10-03)', () => {
    it('a password-only session reaches only @AdminBeforeMfa routes and names nobody', async () => {
      const { id, email } = await createAdmin('mfa');
      const admin = await adminSession(email);
      const read = await http()
        .get('/api/v1/admin/auth/session')
        .set('Cookie', adminCookie(admin.token))
        .expect(200);
      expect(read.body).toEqual({
        admin: null,
        permissions: [],
        stepUpExpiresAt: null,
        mfaVerified: false,
        expiresAt: expect.any(String),
        idleExpiresAt: expect.any(String),
        csrfToken: admin.csrf,
      });
      for (const req of [
        http().get('/api/v1/admin/probe/whoami'),
        http().post('/api/v1/admin/probe/action').set('X-CSRF-Token', admin.csrf),
      ]) {
        const res = await req.set('Cookie', adminCookie(admin.token)).expect(403);
        expect(res.body.error.code).toBe('ADMIN_MFA_REQUIRED');
      }
      await verifyMfaInDb(admin.token);
      const who = await http()
        .get('/api/v1/admin/probe/whoami')
        .set('Cookie', adminCookie(admin.token))
        .expect(200);
      expect(who.body).toEqual({ adminId: id, mfaVerified: true });
      const after = await http()
        .get('/api/v1/admin/auth/session')
        .set('Cookie', adminCookie(admin.token))
        .expect(200);
      expect(after.body.admin).toEqual({ id, email, role: 'owner' });
      expect(after.body.mfaVerified).toBe(true);
    });
  });

  describe('timeouts', () => {
    const session = (token: string) =>
      http().get('/api/v1/admin/auth/session').set('Cookie', adminCookie(token));
    const shift = async (token: string, data: Record<string, Date>) =>
      db.adminSession.update({ where: { tokenHash: sha256(token) }, data });

    it('idle: ends after the configured minutes without a request, slides with use', async () => {
      const { email } = await createAdmin('idle');
      const a = await adminSession(email);
      await verifyMfaInDb(a.token);
      const now = Date.now();
      // Used just within the idle window: still alive, and the request counts as use.
      const signedIn = new Date(now - (IDLE_MINUTES + 5) * MIN);
      await shift(a.token, {
        createdAt: signedIn,
        mfaVerifiedAt: signedIn,
        lastUsedAt: new Date(now - (IDLE_MINUTES - 1) * MIN),
      });
      const alive = await session(a.token).expect(200);
      const idleEnd = Date.parse(alive.body.idleExpiresAt as string);
      expect(idleEnd).toBeGreaterThan(now + (IDLE_MINUTES - 1) * MIN);
      const row = await db.adminSession.findUniqueOrThrow({
        where: { tokenHash: sha256(a.token) },
      });
      expect(row.lastUsedAt.getTime()).toBeGreaterThanOrEqual(now - 1_000);
      // Not used for longer than the idle timeout: gone, cookie cleared.
      await shift(a.token, { lastUsedAt: new Date(Date.now() - (IDLE_MINUTES * MIN + 1_000)) });
      const dead = await session(a.token).expect(401);
      expect(dead.headers['set-cookie']?.[0]).toMatch(
        /^__Host-admin_session=; Path=\/; Max-Age=0;/,
      );
    });

    it('absolute: ends at the configured lifetime even while in use', async () => {
      const { email } = await createAdmin('absolute');
      const a = await adminSession(email);
      const now = Date.now();
      const created = new Date(now - ABSOLUTE_MINUTES * MIN - 1_000);
      await shift(a.token, {
        createdAt: created,
        mfaVerifiedAt: created,
        expiresAt: new Date(created.getTime() + ABSOLUTE_MINUTES * MIN),
        lastUsedAt: new Date(now - 1_000),
      });
      await session(a.token).expect(401);
      // A row whose stored expiry is later than the configured lifetime is still cut at it.
      const b = await adminSession(email);
      const created2 = new Date(now - ABSOLUTE_MINUTES * MIN - 1_000);
      await shift(b.token, {
        createdAt: created2,
        mfaVerifiedAt: created2,
        expiresAt: new Date(created2.getTime() + 11 * 60 * MIN),
        lastUsedAt: new Date(now - 1_000),
      });
      await session(b.token).expect(401);
    });

    it('MFA pending: a password-only session ends 5 minutes after sign-in', async () => {
      const { email } = await createAdmin('pending-expiry');
      const a = await adminSession(email);
      const now = Date.now();
      await shift(a.token, {
        createdAt: new Date(now - 5 * MIN - 1_000),
        lastUsedAt: new Date(now - 1_000),
      });
      await session(a.token).expect(401);
    });

    it('a disabled identity loses its sessions at once', async () => {
      const { id, email } = await createAdmin('disable');
      const a = await adminSession(email);
      await verifyMfaInDb(a.token);
      await session(a.token).expect(200);
      await db.adminIdentity.update({ where: { id }, data: { status: 'disabled' } });
      await session(a.token).expect(401);
      await http()
        .get('/api/v1/admin/probe/whoami')
        .set('Cookie', adminCookie(a.token))
        .expect(401);
    });
  });

  describe('sign-out', () => {
    it('revokes the session server-side and clears the cookie', async () => {
      const { email } = await createAdmin('logout');
      const a = await adminSession(email);
      // A live session needs its admin CSRF token to sign out.
      await http()
        .post('/api/v1/admin/auth/logout')
        .set('Cookie', adminCookie(a.token))
        .expect(403);
      const res = await http()
        .post('/api/v1/admin/auth/logout')
        .set('Cookie', adminCookie(a.token))
        .set('X-CSRF-Token', a.csrf)
        .expect(204);
      expect(res.headers['set-cookie']?.[0]).toMatch(/^__Host-admin_session=; Path=\/; Max-Age=0;/);
      const row = await db.adminSession.findUniqueOrThrow({
        where: { tokenHash: sha256(a.token) },
      });
      expect(row.revokedReason).toBe('sign_out');
      expect(row.revokedAt).not.toBeNull();
      // The old cookie is useless from now on, even replayed.
      await http()
        .get('/api/v1/admin/auth/session')
        .set('Cookie', adminCookie(a.token))
        .expect(401);
      // Idempotent: without a (live) session it still answers 204.
      await http().post('/api/v1/admin/auth/logout').expect(204);
      await http()
        .post('/api/v1/admin/auth/logout')
        .set('Cookie', adminCookie(a.token))
        .expect(204);
    });

    it('admin sign-out does not end a customer session presented with it', async () => {
      const { email } = await createAdmin('logout-cross');
      const customer = await customerSession(uniqueEmail('logout-cross-customer'));
      const a = await adminSession(email);
      await http()
        .post('/api/v1/admin/auth/logout')
        .set('Cookie', `${customerCookie(customer.token)}; ${adminCookie(a.token)}`)
        .set('X-CSRF-Token', a.csrf)
        .expect(204);
      await http()
        .get('/api/v1/auth/session')
        .set('Cookie', customerCookie(customer.token))
        .expect(200);
    });
  });

  describe('brute-force protection', () => {
    it('admin-auth class: 5 sign-in attempts per 15 minutes per client address, own budget', async () => {
      const ip = freshIp();
      for (let i = 0; i < 5; i++) {
        await adminLogin(uniqueEmail('rl'), 'wrong password', ip).expect(401);
      }
      const limited = await adminLogin(uniqueEmail('rl'), 'wrong password', ip).expect(429);
      expect(limited.body.error.code).toBe('RATE_LIMITED');
      expect(limited.body.error.details.policy).toBe('admin-auth');
      expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);
      // The customer sign-in budget of the same address is separate.
      await http()
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', ip)
        .send({ email: uniqueEmail('rl-customer'), password: 'wrong password' })
        .expect(401);
    });

    it('progressive lockout per admin address, separate from the customer lockout', async () => {
      const { email } = await createAdmin('lockout');
      for (let i = 0; i < 5; i++) await adminLogin(email, 'wrong password').expect(401);
      // Locked: even the right password is refused without checking it.
      const locked = await adminLogin(email).expect(429);
      expect(locked.body.error.details.policy).toBe('login-account');
      expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
      // An unknown address locks the same way (no enumeration through the lockout).
      const unknown = uniqueEmail('lockout-unknown');
      for (let i = 0; i < 5; i++) await adminLogin(unknown, 'wrong password').expect(401);
      await adminLogin(unknown).expect(429);
      // The customer domain's lockout for the same address is untouched.
      await customerSession(email);
    });
  });

  describe('database guarantees', () => {
    it('refuses plaintext hashes, active identities without a password, long sessions', async () => {
      await expect(
        db.adminIdentity.create({
          data: {
            email: uniqueEmail('plain'),
            role: 'owner',
            status: 'pending',
            passwordHash: 'hunter2',
          },
        }),
      ).rejects.toThrow();
      await expect(
        db.adminIdentity.create({
          data: { email: uniqueEmail('nopw'), role: 'owner', status: 'active', passwordHash: null },
        }),
      ).rejects.toThrow();
      const { id } = await createAdmin('ceiling');
      const now = new Date();
      await expect(
        db.adminSession.create({
          data: {
            adminId: id,
            tokenHash: sha256(`ceiling-${now.getTime()}`),
            createdAt: now,
            lastUsedAt: now,
            expiresAt: new Date(now.getTime() + 12 * 60 * MIN + 1_000),
          },
        }),
      ).rejects.toThrow();
      await expect(
        db.adminSession.create({
          data: {
            adminId: id,
            tokenHash: new Uint8Array(16),
            createdAt: now,
            lastUsedAt: now,
            expiresAt: new Date(now.getTime() + MIN),
          },
        }),
      ).rejects.toThrow();
    });

    it('admin tables do not reference users and no customer table references them', async () => {
      const refs = await db.$queryRaw<{ table: string; ref: string }[]>`
        SELECT c.conrelid::regclass::text AS table, c.confrelid::regclass::text AS ref
        FROM pg_constraint c
        WHERE c.contype = 'f'
          AND (c.conrelid::regclass::text LIKE 'admin_%' OR c.confrelid::regclass::text LIKE 'admin_%')
        ORDER BY 1, 2`;
      expect(refs).toEqual([
        { table: 'admin_enrolment_tokens', ref: 'admin_identities' },
        { table: 'admin_mfa_factors', ref: 'admin_identities' },
        { table: 'admin_passkeys', ref: 'admin_identities' },
        { table: 'admin_recovery_codes', ref: 'admin_identities' },
        { table: 'admin_sessions', ref: 'admin_identities' },
        { table: 'admin_webauthn_challenges', ref: 'admin_identities' },
        { table: 'admin_webauthn_challenges', ref: 'admin_sessions' },
      ]);
      const columns = await db.$queryRaw<{ column_name: string }[]>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'users'`;
      expect(columns.map((c) => c.column_name).filter((c) => /admin|role/i.test(c))).toEqual([]);
    });
  });
});
