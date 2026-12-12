import 'reflect-metadata';
import { createHash } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { SoftAuthenticator } from './support/soft-authenticator.js';
import { waitForRedisReady } from './integration/app-readiness.js';

// Integration (backlog P10-03 passkeys, ADR-0088): admin passkeys through the real app on a real
// PostgreSQL and Redis, with a software authenticator producing real WebAuthn responses —
// first-factor registration (completes MFA, issues recovery codes), sign-in MFA and step-up with a
// passkey, single-use and purpose-bound server-side challenges (replay, expiry, cross-purpose),
// wrong origin / RP id / missing user verification refused, counter regression refused and
// reported, adding a passkey needs MFA and a fresh step-up, list and remove with the last-factor
// rule, recovery codes still working, a customer session refused, and every step audited.

const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const RP_ID = 'admin.localhost';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5a).toString('base64');

let seq = 0;
const uniqueEmail = (label: string) => `adm.pk.${label}.${Date.now()}.${++seq}@example.test`;
let ipSeq = 0;
const freshIp = () => {
  const n = ++ipSeq;
  return `100.66.${Math.floor(n / 250)}.${(n % 250) + 1}`;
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

interface PasskeyAdmin {
  id: string;
  email: string;
  authenticator: SoftAuthenticator;
  passkeyId: string;
  recoveryCodes: string[];
  session: Session;
}

describe('admin passkeys (real PostgreSQL + Redis, software authenticator)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  const http = () => request(app.getHttpServer());

  function call(
    method: 'get' | 'post' | 'delete',
    path: string,
    s: Session,
    body?: object,
  ): request.Test {
    const agent = http();
    let req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', `__Host-admin_session=${s.token}`);
    if (method !== 'get') req = req.set('X-CSRF-Token', s.csrf);
    return body ? req.send(body) : req;
  }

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

  async function createIdentity(label: string, role: AdminRole = 'support_admin') {
    const email = uniqueEmail(label);
    const { id } = await db.adminIdentity.create({
      data: { email, role, status: 'active', passwordHash: await hashPassword(PASSWORD) },
      select: { id: true },
    });
    return { id, email };
  }

  /** An admin whose only factor is a passkey, with the MFA-complete session registration made. */
  async function passkeyAdmin(label: string, role?: AdminRole): Promise<PasskeyAdmin> {
    const { id, email } = await createIdentity(label, role);
    const pre = await signIn(email);
    const options = await call('post', '/admin/mfa/passkeys/registration/options', pre).expect(200);
    const authenticator = new SoftAuthenticator(RP_ID, ADMIN_ORIGIN);
    const res = await call('post', '/admin/mfa/passkeys/registration/verify', pre, {
      response: authenticator.register(options.body),
      name: 'Laptop',
    }).expect(200);
    return {
      id,
      email,
      authenticator,
      passkeyId: res.body.passkey.id as string,
      recoveryCodes: res.body.recoveryCodes as string[],
      session: rotated(res),
    };
  }

  async function authOptions(s: Session, purpose: 'sign_in' | 'step_up') {
    const res = await call('post', '/admin/mfa/passkeys/authentication/options', s, {
      purpose,
    }).expect(200);
    return res.body as { challenge: string; allowCredentials: { id: string }[] };
  }

  /** Signs in with password + passkey; returns the MFA-complete session. */
  async function passkeySignIn(admin: PasskeyAdmin): Promise<Session> {
    const pre = await signIn(admin.email);
    const options = await authOptions(pre, 'sign_in');
    const res = await call('post', '/admin/mfa/verify', pre, {
      method: 'passkey',
      response: admin.authenticator.authenticate(options),
    }).expect(200);
    return rotated(res);
  }

  /** Moves a session's sign-in, MFA and step-up times into the past (stale step-up). */
  async function age(s: Session, minutes: number): Promise<void> {
    const count = await db.$executeRaw`
      UPDATE admin_sessions
         SET created_at = created_at - make_interval(mins => ${minutes}),
             mfa_verified_at = mfa_verified_at - make_interval(mins => ${minutes}),
             reauthenticated_at = reauthenticated_at - make_interval(mins => ${minutes})
       WHERE token_hash = ${sha256(s.token)}`;
    expect(count).toBe(1);
  }

  const auditOf = (action: string, targetAdminId: string) =>
    db.adminAuditEvent.findMany({
      where: { action, targetAdminId },
      orderBy: { seq: 'asc' },
      select: { outcome: true, details: true, actorType: true },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}adminpk`;
    process.env.TRUST_PROXY = '1';
    process.env.CORS_ORIGINS = WEB_ORIGIN;
    process.env.ADMIN_CORS_ORIGINS = ADMIN_ORIGIN;
    process.env.ADMIN_MFA_ENCRYPTION_KEY = ENCRYPTION_KEY;
    process.env.ADMIN_WEBAUTHN_RP_ID = RP_ID;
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
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    for (const key of [
      'TRUST_PROXY',
      'CORS_ORIGINS',
      'ADMIN_CORS_ORIGINS',
      'ADMIN_MFA_ENCRYPTION_KEY',
      'ADMIN_WEBAUTHN_RP_ID',
    ])
      delete process.env[key];
  });

  describe('registration', () => {
    it('registers a first factor from a password-only session and completes MFA', async () => {
      const { id, email } = await createIdentity('first');
      const pre = await signIn(email);
      const status = await call('get', '/admin/mfa', pre).expect(200);
      expect(status.body).toMatchObject({
        passkeys: { count: 0, available: true },
        enrolmentRequired: true,
      });
      const options = await call('post', '/admin/mfa/passkeys/registration/options', pre).expect(
        200,
      );
      expect(options.body).toMatchObject({
        rp: { id: RP_ID },
        user: { name: 'admin' },
        attestation: 'none',
        authenticatorSelection: { userVerification: 'required' },
      });
      expect(JSON.stringify(options.body)).not.toContain(email);
      const authenticator = new SoftAuthenticator(RP_ID, ADMIN_ORIGIN, { backupEligible: true });
      const res = await call('post', '/admin/mfa/passkeys/registration/verify', pre, {
        response: authenticator.register(options.body),
        name: 'Work laptop',
      }).expect(200);
      expect(res.body).toMatchObject({
        passkey: { name: 'Work laptop', transports: ['internal'], backupEligible: true },
        mfaVerified: true,
      });
      expect(res.body.recoveryCodes).toHaveLength(10);
      const full = rotated(res);
      expect(full.token).not.toBe(pre.token);
      // The old password-only session was rotated away.
      await call('get', '/admin/auth/session', pre).expect(401);
      const session = await call('get', '/admin/auth/session', full).expect(200);
      expect(session.body.admin).toMatchObject({ id });
      // Public data only: credential id, COSE key, counter; nothing else to protect.
      const row = await db.adminPasskey.findFirstOrThrow({ where: { adminId: id } });
      expect(Buffer.from(row.credentialId).toString('base64url')).toBe(authenticator.id);
      expect(row.publicKey.length).toBeGreaterThan(64);
      expect(row.signCount).toBe(0n);
      // The challenge is gone (single use).
      expect(await db.adminWebauthnChallenge.count({ where: { adminId: id } })).toBe(0);
      const started = await auditOf('admin.mfa.passkey_registration_started', id);
      const registered = await auditOf('admin.mfa.passkey_registered', id);
      expect(started.map((e) => e.outcome)).toEqual(['success']);
      expect(registered).toMatchObject([
        { outcome: 'success', details: { passkeyId: row.id, recoverySetIssued: true } },
      ]);
    });

    it('refuses a registration from another origin, RP id, without user verification, or replayed', async () => {
      const { id, email } = await createIdentity('reg-refused');
      const pre = await signIn(email);
      const authenticator = new SoftAuthenticator(RP_ID, ADMIN_ORIGIN);
      for (const opts of [
        { origin: 'http://evil.localhost:3100' },
        { origin: WEB_ORIGIN },
        { rpId: 'evil.localhost' },
        { userVerified: false },
      ]) {
        const options = await call('post', '/admin/mfa/passkeys/registration/options', pre).expect(
          200,
        );
        const res = await call('post', '/admin/mfa/passkeys/registration/verify', pre, {
          response: authenticator.register(options.body, opts),
        }).expect(400);
        expect(res.body.error.code).toBe('ADMIN_PASSKEY_REGISTRATION_FAILED');
      }
      // A valid response, but its challenge was already consumed: replay refused.
      const options = await call('post', '/admin/mfa/passkeys/registration/options', pre).expect(
        200,
      );
      const response = authenticator.register(options.body);
      await call('post', '/admin/mfa/passkeys/registration/verify', pre, { response }).expect(200);
      const again = await signIn(email); // a fresh session cannot replay it either
      await call('post', '/admin/mfa/passkeys/registration/verify', again, { response }).expect(
        403,
      );
      expect(await db.adminPasskey.count({ where: { adminId: id } })).toBe(1);
      const refused = await auditOf('admin.mfa.passkey_registered', id);
      expect(refused.filter((e) => e.outcome === 'refused')).toHaveLength(4);
      expect(refused[0]!.details).toMatchObject({ reason: 'invalid_response' });
    });

    it('adding a passkey once a factor exists needs MFA and a fresh step-up', async () => {
      const admin = await passkeyAdmin('second');
      // Password-only session of an identity with a factor: refused.
      const pre = await signIn(admin.email);
      const refused = await call('post', '/admin/mfa/passkeys/registration/options', pre).expect(
        403,
      );
      expect(refused.body.error.code).toBe('ADMIN_MFA_REQUIRED');
      // MFA-complete but stale: step-up required.
      const full = await passkeySignIn(admin);
      await age(full, 10);
      const stale = await call('post', '/admin/mfa/passkeys/registration/options', full).expect(
        403,
      );
      expect(stale.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
      // Fresh: allowed; the existing passkey is excluded; no new recovery codes.
      const fresh = await passkeySignIn(admin);
      const options = await call('post', '/admin/mfa/passkeys/registration/options', fresh).expect(
        200,
      );
      expect(options.body.excludeCredentials.map((c: { id: string }) => c.id)).toEqual([
        admin.authenticator.id,
      ]);
      const second = new SoftAuthenticator(RP_ID, ADMIN_ORIGIN);
      const res = await call('post', '/admin/mfa/passkeys/registration/verify', fresh, {
        response: second.register(options.body),
        name: 'Security key',
      }).expect(200);
      expect(res.body.recoveryCodes).toBeUndefined();
      expect(res.body.csrfToken).toBeUndefined();
      // Re-registering the same credential is refused.
      const dup = await call('post', '/admin/mfa/passkeys/registration/options', fresh).expect(200);
      await call('post', '/admin/mfa/passkeys/registration/verify', fresh, {
        response: second.register(dup.body),
      }).expect(400);
      const list = await call('get', '/admin/mfa/passkeys', fresh).expect(200);
      expect(list.body.passkeys.map((p: { name: string }) => p.name)).toEqual([
        'Laptop',
        'Security key',
      ]);
      expect(JSON.stringify(list.body)).not.toMatch(/publicKey|credentialId/);
    });
  });

  describe('sign-in MFA with a passkey', () => {
    it('completes MFA, advances the counter and is audited', async () => {
      const admin = await passkeyAdmin('signin');
      const pre = await signIn(admin.email);
      const options = await authOptions(pre, 'sign_in');
      expect(options.allowCredentials.map((c) => c.id)).toEqual([admin.authenticator.id]);
      expect(options).toMatchObject({ rpId: RP_ID, userVerification: 'required' });
      const res = await call('post', '/admin/mfa/verify', pre, {
        method: 'passkey',
        response: admin.authenticator.authenticate(options),
      }).expect(200);
      expect(res.body.mfaVerified).toBe(true);
      const full = rotated(res);
      await call('get', '/admin/mfa/passkeys', full).expect(200);
      const row = await db.adminPasskey.findUniqueOrThrow({ where: { id: admin.passkeyId } });
      expect(row.signCount).toBe(1n);
      expect(row.lastUsedAt).not.toBeNull();
      const verified = await auditOf('admin.mfa.verify', admin.id);
      expect(verified.at(-1)).toMatchObject({
        outcome: 'success',
        details: { method: 'passkey', purpose: 'sign_in', passkeyId: admin.passkeyId },
      });
    });

    it('refuses a replayed, expired, foreign-origin, wrong-RP or unverified assertion', async () => {
      const admin = await passkeyAdmin('replay');
      const pre = await signIn(admin.email);
      const invalid = async (response: object) => {
        const res = await call('post', '/admin/mfa/verify', pre, {
          method: 'passkey',
          response,
        }).expect(401);
        expect(res.body.error.code).toBe('ADMIN_MFA_INVALID_CODE');
      };
      // Replay: a correct assertion, but its challenge was consumed by the first attempt.
      const options = await authOptions(pre, 'sign_in');
      const first = admin.authenticator.authenticate(options, { origin: 'http://evil.localhost' });
      await invalid(first);
      await invalid(admin.authenticator.authenticate(options)); // same challenge, now spent
      // Wrong RP id, no user verification, a challenge the server never issued.
      for (const opts of [{ rpId: 'evil.localhost' }, { userVerified: false }]) {
        await invalid(admin.authenticator.authenticate(await authOptions(pre, 'sign_in'), opts));
      }
      await authOptions(pre, 'sign_in');
      await invalid(
        admin.authenticator.authenticate({ challenge: Buffer.alloc(32, 1).toString('base64url') }),
      );
      // Expired challenge.
      const late = await authOptions(pre, 'sign_in');
      await db.$executeRaw`
        UPDATE admin_webauthn_challenges
           SET created_at = created_at - interval '5 minutes',
               expires_at = expires_at - interval '5 minutes'
         WHERE admin_identity_id = ${admin.id}::uuid`;
      // The lockout (5 failures) is reached on this sixth failure's predecessor: expect 401/429.
      const res = await call('post', '/admin/mfa/verify', pre, {
        method: 'passkey',
        response: admin.authenticator.authenticate(late),
      });
      expect([401, 429]).toContain(res.status);
      const refused = (await auditOf('admin.mfa.verify', admin.id)).filter(
        (e) => e.outcome === 'refused',
      );
      expect(refused.length).toBeGreaterThanOrEqual(5);
      expect(refused[0]!.details).toMatchObject({ method: 'passkey', reason: 'invalid_code' });
      expect(await auditOf('admin.mfa.lockout', admin.id)).toHaveLength(1);
    });

    it('refuses a step-up challenge for sign-in (purpose-bound) and step-up options before MFA', async () => {
      const admin = await passkeyAdmin('purpose');
      const pre = await signIn(admin.email);
      const refused = await call('post', '/admin/mfa/passkeys/authentication/options', pre, {
        purpose: 'step_up',
      }).expect(403);
      expect(refused.body.error.code).toBe('ADMIN_MFA_REQUIRED');
      // A step-up challenge of an MFA-complete session does not verify a sign-in elsewhere.
      const stepUpOptions = await authOptions(admin.session, 'step_up');
      await authOptions(pre, 'sign_in');
      await call('post', '/admin/mfa/verify', pre, {
        method: 'passkey',
        response: admin.authenticator.authenticate(stepUpOptions),
      }).expect(401);
    });

    it('refuses a counter that does not grow (clone) and reports it', async () => {
      const admin = await passkeyAdmin('clone');
      await passkeySignIn(admin); // counter 1
      await passkeySignIn(admin); // counter 2
      const pre = await signIn(admin.email);
      const options = await authOptions(pre, 'sign_in');
      await call('post', '/admin/mfa/verify', pre, {
        method: 'passkey',
        response: admin.authenticator.authenticate(options, { counter: 2 }),
      }).expect(401);
      const row = await db.adminPasskey.findUniqueOrThrow({ where: { id: admin.passkeyId } });
      expect(row.signCount).toBe(2n);
      const clone = await auditOf('admin.mfa.passkey_clone_suspected', admin.id);
      expect(clone).toMatchObject([
        {
          outcome: 'refused',
          actorType: 'system',
          details: { passkeyId: admin.passkeyId, purpose: 'sign_in' },
        },
      ]);
      const verify = await auditOf('admin.mfa.verify', admin.id);
      expect(verify.at(-1)).toMatchObject({
        outcome: 'refused',
        details: { method: 'passkey', reason: 'counter_regression' },
      });
    });

    it('accepts authenticators that never count (counter always 0)', async () => {
      const { email } = await createIdentity('zero');
      const pre = await signIn(email);
      const options = await call('post', '/admin/mfa/passkeys/registration/options', pre).expect(
        200,
      );
      const authenticator = new SoftAuthenticator(RP_ID, ADMIN_ORIGIN, { useCounter: false });
      await call('post', '/admin/mfa/passkeys/registration/verify', pre, {
        response: authenticator.register(options.body),
      }).expect(200);
      for (let i = 0; i < 2; i++) {
        const s = await signIn(email);
        const o = await authOptions(s, 'sign_in');
        await call('post', '/admin/mfa/verify', s, {
          method: 'passkey',
          response: authenticator.authenticate(o),
        }).expect(200);
      }
    });

    it('answers 409 ADMIN_PASSKEY_NOT_ENROLLED for an identity without passkeys', async () => {
      const { email } = await createIdentity('none');
      const pre = await signIn(email);
      const res = await call('post', '/admin/mfa/passkeys/authentication/options', pre, {
        purpose: 'sign_in',
      }).expect(409);
      expect(res.body.error.code).toBe('ADMIN_PASSKEY_NOT_ENROLLED');
    });

    it('recovery codes still work for a passkey-only admin', async () => {
      const admin = await passkeyAdmin('recovery');
      const pre = await signIn(admin.email);
      await call('post', '/admin/mfa/verify', pre, {
        method: 'recovery_code',
        code: admin.recoveryCodes[0],
      }).expect(200);
    });
  });

  describe('step-up with a passkey', () => {
    it('re-verifies with a passkey, unlocking sensitive routes, audited', async () => {
      const admin = await passkeyAdmin('stepup');
      const full = admin.session;
      await age(full, 10);
      const stale = await call('post', '/admin/mfa/recovery-codes', full).expect(403);
      expect(stale.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
      // A sign-in challenge cannot be used for step-up.
      const signInChallenge = await authOptions(full, 'sign_in');
      await call('post', '/admin/auth/step-up', full, {
        method: 'passkey',
        response: admin.authenticator.authenticate(signInChallenge),
      }).expect(401);
      const options = await authOptions(full, 'step_up');
      const res = await call('post', '/admin/auth/step-up', full, {
        method: 'passkey',
        response: admin.authenticator.authenticate(options),
      }).expect(200);
      const stepped = rotated(res);
      await call('post', '/admin/mfa/recovery-codes', stepped).expect(200);
      const audit = await auditOf('admin.auth.step_up', admin.id);
      expect(audit.map((e) => [e.outcome, (e.details as { method: string }).method])).toEqual([
        ['refused', 'passkey'],
        ['success', 'passkey'],
      ]);
    });
  });

  describe('removal and the last-factor rule', () => {
    it('never removes the last factor; removes one of several; 404 for another admin’s', async () => {
      const admin = await passkeyAdmin('remove');
      const last = await call(
        'delete',
        `/admin/mfa/passkeys/${admin.passkeyId}`,
        admin.session,
      ).expect(409);
      expect(last.body.error.code).toBe('ADMIN_MFA_LAST_FACTOR');
      // Add TOTP (MFA-complete, fresh), then the passkey can go — and TOTP is now the last.
      const begun = await call('post', '/admin/mfa/totp/enrolment', admin.session).expect(200);
      const secret = base32Decode(begun.body.secret as string)!;
      await call('post', '/admin/mfa/totp/enrolment/confirm', admin.session, {
        code: hotp(secret, totpStep(Date.now())),
      }).then((res) => {
        expect(res.status).toBe(200);
        admin.session = rotated(res);
      });
      const other = await passkeyAdmin('remove-other');
      await call('delete', `/admin/mfa/passkeys/${other.passkeyId}`, admin.session).expect(404);
      await call('delete', `/admin/mfa/passkeys/${admin.passkeyId}`, admin.session).expect(204);
      await call('delete', '/admin/mfa/totp', admin.session).expect(409);
      expect(await db.adminPasskey.count({ where: { adminId: admin.id } })).toBe(0);
      const audit = await auditOf('admin.mfa.passkey_removed', admin.id);
      expect(audit).toMatchObject([
        { outcome: 'refused', details: { reason: 'last_factor' } },
        { outcome: 'success', details: { passkeyId: admin.passkeyId } },
      ]);
    });

    it('a passkey makes a confirmed TOTP factor removable', async () => {
      const { email } = await createIdentity('totp-first', 'owner');
      const pre = await signIn(email);
      const begun = await call('post', '/admin/mfa/totp/enrolment', pre).expect(200);
      const secret = base32Decode(begun.body.secret as string)!;
      const confirmed = await call('post', '/admin/mfa/totp/enrolment/confirm', pre, {
        code: hotp(secret, totpStep(Date.now())),
      }).expect(200);
      const full = rotated(confirmed);
      const options = await call('post', '/admin/mfa/passkeys/registration/options', full).expect(
        200,
      );
      const authenticator = new SoftAuthenticator(RP_ID, ADMIN_ORIGIN);
      await call('post', '/admin/mfa/passkeys/registration/verify', full, {
        response: authenticator.register(options.body),
      }).expect(200);
      // Owner-passkey policy is off by default: the Owner may still use TOTP (decision #78).
      const again = await signIn(email);
      await call('post', '/admin/mfa/verify', again, {
        method: 'totp',
        code: hotp(secret, totpStep(Date.now()) + 1),
      }).expect(200);
      await call('delete', '/admin/mfa/totp', full).expect(204);
    });

    it('removal needs a fresh step-up', async () => {
      const admin = await passkeyAdmin('remove-stale');
      await age(admin.session, 10);
      const res = await call(
        'delete',
        `/admin/mfa/passkeys/${admin.passkeyId}`,
        admin.session,
      ).expect(403);
      expect(res.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
    });
  });

  describe('customer domain', () => {
    it('a customer session reaches no passkey route', async () => {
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
      const routes: ['get' | 'post' | 'delete', string][] = [
        ['post', '/admin/mfa/passkeys/registration/options'],
        ['post', '/admin/mfa/passkeys/registration/verify'],
        ['post', '/admin/mfa/passkeys/authentication/options'],
        ['get', '/admin/mfa/passkeys'],
        ['delete', '/admin/mfa/passkeys/0190a000-0000-7000-8000-00000000abcd'],
      ];
      for (const [method, path] of routes) {
        const agent = http();
        const res = await agent[method](`/api/v1${path}`)
          .set('X-Forwarded-For', freshIp())
          .set('Cookie', `__Host-session=${token}`)
          .set('X-CSRF-Token', login.body.csrfToken as string)
          .send({});
        expect({ path, status: res.status, code: res.body?.error?.code }).toEqual({
          path,
          status: 401,
          code: 'UNAUTHENTICATED',
        });
      }
    });
  });
});
