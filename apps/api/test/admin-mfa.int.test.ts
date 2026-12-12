import 'reflect-metadata';
import { createHash } from 'node:crypto';
import { Get, Module, type INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { AdminSelfService, CurrentAdmin, type AdminPrincipal } from '../src/common/auth/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { AdminController } from '../src/modules/admin/admin-controller.decorator.js';
import { adminCsrfTokenFor } from '../src/modules/admin/admin-session-cookie.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { waitForRedisReady } from './integration/app-readiness.js';

// Integration (backlog P10-03, ADR-0084): admin MFA through the real app on a real PostgreSQL and
// Redis — TOTP enrolment and confirmation, verification at sign-in, session upgrade with token
// rotation, wrong and replayed codes, single-use recovery codes and their regeneration, the
// per-admin lockout and the `admin-mfa` rate limit, the last-factor rule, and that a customer
// session can never take an MFA step. Admins are created directly in the database (no HTTP route
// creates one); every address, admin and client address is unique.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5a).toString('base64');

let seq = 0;
const uniqueEmail = (label: string) => `adm.mfa.${label}.${Date.now()}.${++seq}@example.test`;
let ipSeq = 0;
/** A fresh client address (TEST-NET-2) for one request or scenario. */
const freshIp = () => `198.51.100.${++ipSeq}`;
const sha256 = (token: string) => new Uint8Array(createHash('sha256').update(token).digest());

/** A route at the default admin level (MFA required). */
// Deny by default (P10-04): even a probe declares what it needs.
@AdminSelfService()
@AdminController('mfa-probe')
class AdminMfaProbeController {
  @Get('whoami')
  whoami(@CurrentAdmin() admin: AdminPrincipal): { adminId: string; mfaVerified: boolean } {
    return { adminId: admin.adminId, mfaVerified: admin.mfaVerified };
  }
}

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

describe('admin MFA (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  const http = () => request(app.getHttpServer());
  const cookie = (s: Session) => `__Host-admin_session=${s.token}`;

  async function createAdmin(label: string): Promise<{ id: string; email: string }> {
    const email = uniqueEmail(label);
    const admin = await db.adminIdentity.create({
      data: { email, role: 'owner', status: 'active', passwordHash: await hashPassword(PASSWORD) },
      select: { id: true },
    });
    return { id: admin.id, email };
  }

  async function signIn(email: string): Promise<Session> {
    const res = await http()
      .post('/api/v1/admin/auth/login')
      .set('X-Forwarded-For', freshIp())
      .send({ email, password: PASSWORD })
      .expect(200);
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no admin cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  function post(path: string, s: Session, body?: object, ip = freshIp()) {
    const req = http()
      .post(`/api/v1/admin/mfa${path}`)
      .set('X-Forwarded-For', ip)
      .set('Cookie', cookie(s))
      .set('X-CSRF-Token', s.csrf);
    return body ? req.send(body) : req;
  }

  const whoami = (s: Session) =>
    http().get('/api/v1/admin/mfa-probe/whoami').set('Cookie', cookie(s));

  /** The session a completed MFA step returned (new cookie and CSRF token). */
  function upgraded(res: request.Response): Session {
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no rotated cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  /** The code of the step after the factor's last accepted one (always fresh and in the window). */
  async function nextCode(adminId: string, secret: Buffer): Promise<string> {
    const factor = await db.adminMfaFactor.findFirstOrThrow({ where: { adminId, kind: 'totp' } });
    const last =
      factor.totpLastStep === null ? totpStep(Date.now()) - 1 : Number(factor.totpLastStep);
    return hotp(secret, Math.max(last + 1, totpStep(Date.now()) - 1));
  }

  /** Enrols TOTP from a fresh sign-in; returns the secret, recovery codes and MFA session. */
  async function enrol(
    email: string,
  ): Promise<{ secret: Buffer; recoveryCodes: string[]; session: Session }> {
    const pre = await signIn(email);
    const begun = await post('/totp/enrolment', pre).expect(200);
    const secret = base32Decode(begun.body.secret as string)!;
    const res = await post('/totp/enrolment/confirm', pre, {
      code: hotp(secret, totpStep(Date.now())),
    }).expect(200);
    return {
      secret,
      recoveryCodes: res.body.recoveryCodes as string[],
      session: upgraded(res),
    };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}adminmfa`;
    process.env.TRUST_PROXY = '1';
    process.env.CORS_ORIGINS = WEB_ORIGIN;
    process.env.ADMIN_CORS_ORIGINS = ADMIN_ORIGIN;
    process.env.ADMIN_MFA_ENCRYPTION_KEY = ENCRYPTION_KEY;
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    @Module({ imports: [AppModule], controllers: [AdminMfaProbeController] })
    class AdminMfaProbeModule {}
    app = await createApp(AdminMfaProbeModule, {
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
      'ADMIN_MFA_ENCRYPTION_KEY',
    ])
      delete process.env[key];
  });

  describe('TOTP enrolment', () => {
    it('enrols, confirms, upgrades the session with a rotated token and issues recovery codes', async () => {
      const { id, email } = await createAdmin('enrol');
      const pre = await signIn(email);
      await whoami(pre).expect(403);

      const status = await http().get('/api/v1/admin/mfa').set('Cookie', cookie(pre)).expect(200);
      expect(status.body).toEqual({
        totp: { enrolled: false, pending: false },
        // Passkeys (ADR-0088) are not configured in this file: unavailable, and fail closed.
        passkeys: { count: 0, available: false },
        recoveryCodesRemaining: 0,
        enrolmentRequired: true,
      });
      const passkeyOptions = await post('/passkeys/registration/options', pre).expect(503);
      expect(passkeyOptions.body.error.code).toBe('SERVICE_UNAVAILABLE');

      const begun = await post('/totp/enrolment', pre).expect(200);
      expect(begun.body.secret).toMatch(/^[A-Z2-7]{32}$/);
      expect(begun.body.otpauthUri).toMatch(/^otpauth:\/\/totp\//);
      expect(begun.body.otpauthUri).not.toContain(email.split('@')[0]);
      const secret = base32Decode(begun.body.secret as string)!;
      // Stored encrypted only, and not usable before confirmation.
      const pending = await db.adminMfaFactor.findFirstOrThrow({ where: { adminId: id } });
      expect(pending.confirmedAt).toBeNull();
      expect(Buffer.from(pending.totpSecretCiphertext!).includes(secret)).toBe(false);
      expect(Buffer.from(pending.totpSecretCiphertext!).toString('latin1')).not.toContain(
        begun.body.secret,
      );

      // A wrong code: one answer, no upgrade.
      const wrong = hotp(secret, totpStep(Date.now()) + 5);
      const bad = await post('/totp/enrolment/confirm', pre, { code: wrong }).expect(401);
      expect(bad.body.error.code).toBe('ADMIN_MFA_INVALID_CODE');
      expect(bad.headers['set-cookie']).toBeUndefined();
      await whoami(pre).expect(403);

      const step = totpStep(Date.now());
      const ok = await post('/totp/enrolment/confirm', pre, { code: hotp(secret, step) }).expect(
        200,
      );
      const after = upgraded(ok);
      expect(after.token).not.toBe(pre.token);
      expect(ok.body).toEqual({
        mfaVerified: true,
        expiresAt: expect.any(String),
        csrfToken: adminCsrfTokenFor(after.token),
        recoveryCodes: expect.any(Array),
      });
      expect((ok.headers['set-cookie'] as unknown as string[])[0]).toMatch(
        /^__Host-admin_session=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Strict$/,
      );
      // An MFA-complete session lives longer than the 5-minute password-only window.
      expect(Date.parse(ok.body.expiresAt as string) - Date.now()).toBeGreaterThan(10 * 60_000);
      const codes = ok.body.recoveryCodes as string[];
      expect(codes).toHaveLength(10);

      // Old token is dead (rotated); the new one reaches MFA routes and names the admin.
      await http().get('/api/v1/admin/auth/session').set('Cookie', cookie(pre)).expect(401);
      expect((await whoami(after).expect(200)).body).toEqual({ adminId: id, mfaVerified: true });
      const read = await http()
        .get('/api/v1/admin/auth/session')
        .set('Cookie', cookie(after))
        .expect(200);
      expect(read.body.admin).toEqual({ id, email, role: 'owner' });

      const sessions = await db.adminSession.findMany({
        where: { adminId: id },
        orderBy: { lastUsedAt: 'asc' },
      });
      const old = sessions.find((s) =>
        Buffer.from(s.tokenHash).equals(Buffer.from(sha256(pre.token))),
      )!;
      const fresh = sessions.find((s) =>
        Buffer.from(s.tokenHash).equals(Buffer.from(sha256(after.token))),
      )!;
      expect(old.revokedReason).toBe('rotated');
      expect(fresh.mfaVerifiedAt).not.toBeNull();
      expect(fresh.createdAt).toEqual(old.createdAt);
      expect(fresh.expiresAt).toEqual(old.expiresAt);

      const factor = await db.adminMfaFactor.findFirstOrThrow({ where: { adminId: id } });
      expect(factor.confirmedAt).not.toBeNull();
      expect(Number(factor.totpLastStep)).toBe(step);
      // Recovery codes are stored hashed only.
      const stored = await db.adminRecoveryCode.findMany({ where: { adminId: id } });
      expect(stored).toHaveLength(10);
      const hashes = stored.map((r) => Buffer.from(r.codeHash).toString('hex'));
      for (const code of codes) {
        expect(hashes.join()).not.toContain(Buffer.from(code).toString('hex'));
      }
    });

    it('a password-only session cannot enrol once a factor exists; a second TOTP is refused', async () => {
      const { email } = await createAdmin('reenrol');
      const { session } = await enrol(email);
      const pre = await signIn(email);
      const refused = await post('/totp/enrolment', pre).expect(403);
      expect(refused.body.error.code).toBe('ADMIN_MFA_REQUIRED');
      const twice = await post('/totp/enrolment', session).expect(409);
      expect(twice.body.error.code).toBe('ADMIN_MFA_ALREADY_ENROLLED');
    });

    it('needs the admin CSRF token', async () => {
      const { email } = await createAdmin('csrf');
      const pre = await signIn(email);
      const res = await http()
        .post('/api/v1/admin/mfa/totp/enrolment')
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', cookie(pre))
        .expect(403);
      expect(res.body.error.code).toBe('CSRF_FAILED');
    });
  });

  describe('verification at sign-in', () => {
    it('a valid TOTP code completes MFA; the same code is refused afterwards (replay)', async () => {
      const { id, email } = await createAdmin('verify');
      const { secret } = await enrol(email);

      const first = await signIn(email);
      await whoami(first).expect(403);
      const code = await nextCode(id, secret);
      const ok = await post('/verify', first, { method: 'totp', code }).expect(200);
      const after = upgraded(ok);
      expect(ok.body.recoveryCodes).toBeUndefined();
      await whoami(after).expect(200);
      await whoami(first).expect(401);

      const second = await signIn(email);
      const replay = await post('/verify', second, { method: 'totp', code }).expect(401);
      expect(replay.body.error.code).toBe('ADMIN_MFA_INVALID_CODE');
      await whoami(second).expect(403);
    });

    it('wrong, malformed and never-enrolled codes get one indistinguishable answer', async () => {
      const { email } = await createAdmin('wrong');
      const { secret } = await enrol(email);
      const s = await signIn(email);
      const wrong = await post('/verify', s, {
        method: 'totp',
        code: hotp(secret, totpStep(Date.now()) + 7),
      }).expect(401);
      const malformed = await post('/verify', s, { method: 'totp', code: 'abcdef' }).expect(401);
      const badRecovery = await post('/verify', s, {
        method: 'recovery_code',
        code: 'aaaa-bbbb-cccc-dddd',
      }).expect(401);

      const none = await createAdmin('none');
      const ns = await signIn(none.email);
      const noFactor = await post('/verify', ns, { method: 'totp', code: '123456' }).expect(401);
      const strip = (r: request.Response) => ({ ...r.body.error, requestId: undefined });
      expect(strip(malformed)).toEqual(strip(wrong));
      expect(strip(badRecovery)).toEqual(strip(wrong));
      expect(strip(noFactor)).toEqual(strip(wrong));
      expect(wrong.body.error.code).toBe('ADMIN_MFA_INVALID_CODE');
      // Unknown body fields and methods are a validation error, never a bypass.
      await post('/verify', ns, { method: 'none', code: '123456' }).expect(400);
      await post('/verify', ns, { method: 'totp', code: '123456', skip: true }).expect(400);
    });

    it('locks the admin after 5 failed codes: even a valid code is refused while locked', async () => {
      const { id, email } = await createAdmin('lock');
      const { secret } = await enrol(email);
      const s = await signIn(email);
      for (let i = 0; i < 5; i++) {
        await post('/verify', s, { method: 'totp', code: '000000' }).expect(401);
      }
      const locked = await post('/verify', s, {
        method: 'totp',
        code: await nextCode(id, secret),
      }).expect(429);
      expect(locked.body.error.code).toBe('RATE_LIMITED');
      expect(locked.body.error.details.policy).toBe('login-account');
      expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);
      await whoami(s).expect(403);
      // The lock is per admin: another admin is unaffected.
      const other = await createAdmin('lock-other');
      const o = await enrol(other.email);
      await whoami(o.session).expect(200);
    });

    it('admin-mfa class: 10 MFA requests per 15 minutes per client address', async () => {
      const { email } = await createAdmin('ratelimit');
      const { session } = await enrol(email);
      const ip = freshIp();
      for (let i = 0; i < 10; i++)
        await post('/totp/enrolment', session, undefined, ip).expect(409);
      const limited = await post('/totp/enrolment', session, undefined, ip).expect(429);
      expect(limited.body.error.details.policy).toBe('admin-mfa');
    });
  });

  describe('recovery codes', () => {
    it('each code works once (any case/spacing) and counts down', async () => {
      const { id, email } = await createAdmin('recovery');
      const { recoveryCodes } = await enrol(email);
      const code = recoveryCodes[0]!;

      const s1 = await signIn(email);
      const ok = await post('/verify', s1, {
        method: 'recovery_code',
        code: code.toUpperCase().replace(/-/g, ' '),
      }).expect(200);
      await whoami(upgraded(ok)).expect(200);

      const s2 = await signIn(email);
      const again = await post('/verify', s2, { method: 'recovery_code', code }).expect(401);
      expect(again.body.error.code).toBe('ADMIN_MFA_INVALID_CODE');
      const status = await http().get('/api/v1/admin/mfa').set('Cookie', cookie(s2)).expect(200);
      expect(status.body.recoveryCodesRemaining).toBe(9);
      const used = await db.adminRecoveryCode.count({
        where: { adminId: id, usedAt: { not: null } },
      });
      expect(used).toBe(1);
    });

    it('regenerating needs MFA and invalidates every old code', async () => {
      const { email } = await createAdmin('regen');
      const { recoveryCodes, session } = await enrol(email);
      const pre = await signIn(email);
      const refused = await post('/recovery-codes', pre).expect(403);
      expect(refused.body.error.code).toBe('ADMIN_MFA_REQUIRED');

      const res = await post('/recovery-codes', session).expect(200);
      const fresh = res.body.recoveryCodes as string[];
      expect(fresh).toHaveLength(10);
      expect(fresh.filter((c) => recoveryCodes.includes(c))).toEqual([]);

      const s = await signIn(email);
      await post('/verify', s, { method: 'recovery_code', code: recoveryCodes[1] }).expect(401);
      await post('/verify', s, { method: 'recovery_code', code: fresh[0] }).expect(200);
    });
  });

  describe('factors cannot be removed below one', () => {
    it('removing the last factor is refused; a password-only session cannot try', async () => {
      const { id, email } = await createAdmin('last');
      const { session } = await enrol(email);
      const res = await http()
        .delete('/api/v1/admin/mfa/totp')
        .set('Cookie', cookie(session))
        .set('X-CSRF-Token', session.csrf)
        .expect(409);
      expect(res.body.error.code).toBe('ADMIN_MFA_LAST_FACTOR');
      const pre = await signIn(email);
      const denied = await http()
        .delete('/api/v1/admin/mfa/totp')
        .set('Cookie', cookie(pre))
        .set('X-CSRF-Token', pre.csrf)
        .expect(403);
      expect(denied.body.error.code).toBe('ADMIN_MFA_REQUIRED');
      expect(
        await db.adminMfaFactor.count({ where: { adminId: id, confirmedAt: { not: null } } }),
      ).toBe(1);
    });
  });

  describe('separation from customers', () => {
    it('a customer session can take no MFA step and reach no admin route', async () => {
      const email = uniqueEmail('customer');
      await http()
        .post('/api/v1/auth/register')
        .set('X-Forwarded-For', freshIp())
        .send({ email, password: PASSWORD, locale: 'en', timezone: 'UTC' })
        .expect(202);
      const login = await http()
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', freshIp())
        .send({ email, password: PASSWORD })
        .expect(200);
      const token = cookieFrom(login.headers['set-cookie'], '__Host-session')!;
      const csrf = login.body.csrfToken as string;
      for (const path of [
        '/verify',
        '/totp/enrolment',
        '/totp/enrolment/confirm',
        '/recovery-codes',
      ]) {
        const res = await http()
          .post(`/api/v1/admin/mfa${path}`)
          .set('X-Forwarded-For', freshIp())
          .set('Cookie', `__Host-session=${token}`)
          .set('X-CSRF-Token', csrf)
          .send({ method: 'totp', code: '123456' });
        expect({ path, status: res.status, code: res.body.error?.code }).toEqual({
          path,
          status: 401,
          code: 'UNAUTHENTICATED',
        });
      }
      await http().get('/api/v1/admin/mfa').set('Cookie', `__Host-session=${token}`).expect(401);
      // An admin credential pair submitted with customer cookies changes nothing either.
      await http()
        .get('/api/v1/admin/mfa-probe/whoami')
        .set('Cookie', `__Host-session=${token}`)
        .expect(401);
    });
  });
});
