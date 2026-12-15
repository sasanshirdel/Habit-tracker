import 'reflect-metadata';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Get, Module, type INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { AdminPermissionName } from '../src/common/auth/index.js';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { AdminController } from '../src/modules/admin/admin-controller.decorator.js';
import { AdminRequestAuthenticator } from '../src/modules/admin/admin-authenticator.js';
import { ADMIN_ROLES, roleHasPermission } from '../src/modules/admin/admin-rbac.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { waitForRedisReady } from './integration/app-readiness.js';

// Integration (backlog P10-04, ADR-0086): admin RBAC and step-up through the real app on a real
// PostgreSQL and Redis — the role × endpoint authorization matrix over every MFA-level admin route,
// deny by default (start-up refusal and request-time refusal of an undeclared route), step-up
// freshness, expiry and re-verification, role-escalation refusal, last-Owner protection (also
// under concurrency), the invitation → enrolment → sign-in flow, role changes and disabling taking
// effect on the next request, audit records for every write and refusal, and that a customer
// session still never reaches the admin API. Every address and client address is unique.
/** JSON of database rows (audit `seq` is a BigInt since P10-05). */
const dump = (value: unknown) =>
  JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const NEW_PASSWORD = 'invited admin long passphrase here';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x3c).toString('base64');
const ANY_ID = '0190a000-0000-7000-8000-00000000abcd';

let seq = 0;
const uniqueEmail = (label: string) => `adm.rbac.${label}.${Date.now()}.${++seq}@example.test`;
let ipSeq = 0;
/** A fresh client address (shared address space 100.64/10) for one request or scenario. */
const freshIp = () => {
  const n = ++ipSeq;
  return `100.64.${Math.floor(n / 250)}.${(n % 250) + 1}`;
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
}

/** Every MFA-level admin route with the permission it declares (route-guards keeps the list). */
const MFA_ROUTES: {
  method: 'get' | 'post' | 'put' | 'delete';
  path: string;
  permission: AdminPermissionName | 'self';
  /** A second permission the service checks as well (P10-09: per-account AI usage). */
  alsoNeeds?: AdminPermissionName;
}[] = [
  { method: 'post', path: '/admin/mfa/recovery-codes', permission: 'self' },
  { method: 'delete', path: '/admin/mfa/totp', permission: 'self' },
  { method: 'get', path: '/admin/mfa/passkeys', permission: 'self' },
  { method: 'delete', path: `/admin/mfa/passkeys/${ANY_ID}`, permission: 'self' },
  { method: 'post', path: '/admin/auth/step-up', permission: 'self' },
  { method: 'get', path: '/admin/admins', permission: 'admins.read' },
  { method: 'post', path: '/admin/admins/invitations', permission: 'admins.invite' },
  { method: 'post', path: `/admin/admins/${ANY_ID}/invitation`, permission: 'admins.invite' },
  { method: 'put', path: `/admin/admins/${ANY_ID}/role`, permission: 'admins.roles.change' },
  { method: 'post', path: `/admin/admins/${ANY_ID}/disable`, permission: 'admins.disable' },
  { method: 'post', path: `/admin/admins/${ANY_ID}/enable`, permission: 'admins.disable' },
  { method: 'get', path: '/admin/audit-events', permission: 'audit.read' },
  // P10-12 (ADR-0091): empty bodies / a non-registry key fail validation (400), so no change.
  { method: 'get', path: '/admin/system/modules', permission: 'system.read' },
  { method: 'put', path: `/admin/system/modules/${ANY_ID}`, permission: 'system.flags.write' },
  { method: 'get', path: '/admin/system/maintenance', permission: 'system.read' },
  { method: 'put', path: '/admin/system/maintenance', permission: 'system.maintenance.write' },
  { method: 'get', path: '/admin/system/jobs', permission: 'system.read' },
  { method: 'get', path: '/admin/system/jobs/system/failed', permission: 'system.read' },
  {
    method: 'post',
    path: '/admin/system/jobs/system/failed/no-such-job/retry',
    permission: 'system.jobs.write',
  },
  { method: 'get', path: '/admin/system/errors', permission: 'system.read' },
  // P10-08 part 1 (ADR-0092): reads answer 200 (lookup without a query 400); writes with an empty
  // body / a non-provider key fail validation (400), so nothing changes.
  { method: 'get', path: '/admin/billing/plans', permission: 'plans.read' },
  { method: 'get', path: '/admin/billing/subscriptions', permission: 'subscriptions.read' },
  { method: 'get', path: '/admin/billing/payments', permission: 'payments.read' },
  { method: 'get', path: '/admin/billing/gateways', permission: 'payments.read' },
  {
    method: 'put',
    path: `/admin/billing/gateways/${ANY_ID}`,
    permission: 'payments.providers.write',
  },
  { method: 'get', path: '/admin/billing/users/lookup', permission: 'subscriptions.read' },
  {
    method: 'post',
    path: `/admin/billing/users/${ANY_ID}/plan/grant`,
    permission: 'subscriptions.adjust',
  },
  {
    method: 'post',
    path: `/admin/billing/users/${ANY_ID}/plan/revoke`,
    permission: 'subscriptions.adjust',
  },
  // P10-08 part 2 (ADR-0095): operations reads and the coupon list answer 200; writes with an empty
  // body fail validation (400), so nothing changes.
  { method: 'get', path: '/admin/billing/operations/reconciliation', permission: 'payments.read' },
  { method: 'get', path: '/admin/billing/operations/webhooks', permission: 'payments.read' },
  { method: 'get', path: '/admin/billing/operations/payments', permission: 'payments.read' },
  { method: 'get', path: '/admin/billing/coupons', permission: 'coupons.read' },
  { method: 'post', path: '/admin/billing/coupons', permission: 'coupons.write' },
  {
    method: 'post',
    path: `/admin/billing/coupons/${ANY_ID}/deactivate`,
    permission: 'coupons.write',
  },
  { method: 'post', path: '/admin/billing/plans/pro/drafts', permission: 'plans.write' },
  {
    method: 'post',
    path: `/admin/billing/plans/versions/${ANY_ID}/discard`,
    permission: 'plans.write',
  },
  {
    method: 'post',
    path: `/admin/billing/plans/versions/${ANY_ID}/publish`,
    permission: 'plans.write',
  },
  // P9-10 part 2 (ADR-0102): the refund list answers 200, an unknown payment 404; the refund
  // action with an empty body fails validation (400), so nothing changes.
  {
    method: 'post',
    path: `/admin/billing/payments/${ANY_ID}/refunds`,
    permission: 'payments.refund',
  },
  {
    method: 'get',
    path: `/admin/billing/payments/${ANY_ID}/refunds`,
    permission: 'payments.read',
  },
  { method: 'get', path: '/admin/billing/refunds', permission: 'payments.read' },
  // P10-07 part 1 (ADR-0094): the list answers 200, an unknown id 404, writes with an empty body
  // fail validation (400), so nothing changes.
  { method: 'get', path: '/admin/users', permission: 'users.read' },
  { method: 'get', path: `/admin/users/${ANY_ID}`, permission: 'users.read' },
  { method: 'post', path: `/admin/users/${ANY_ID}/suspend`, permission: 'users.suspend' },
  { method: 'post', path: `/admin/users/${ANY_ID}/restore`, permission: 'users.suspend' },
  { method: 'post', path: `/admin/users/${ANY_ID}/sign-out`, permission: 'users.suspend' },
  // P10-09 part 1 (ADR-0096): reads answer 200 (an unknown account 404); writes with an empty body
  // fail validation (400), so nothing changes.
  { method: 'get', path: '/admin/ai/config', permission: 'ai.read' },
  { method: 'put', path: '/admin/ai/config', permission: 'ai.config.write' },
  { method: 'get', path: '/admin/ai/usage', permission: 'ai.read' },
  {
    method: 'get',
    path: `/admin/ai/users/${ANY_ID}/usage`,
    permission: 'ai.read',
    alsoNeeds: 'users.read',
  },
  { method: 'get', path: '/admin/ai/prompts', permission: 'ai.read' },
  { method: 'post', path: '/admin/ai/prompts/coach.chat/activate', permission: 'ai.config.write' },
  // P10-10 part 1 (ADR-0097): the list answers 200, an unknown entry 404; writes with an empty
  // body fail validation (400), so nothing changes.
  { method: 'get', path: '/admin/content/entries', permission: 'content.read' },
  { method: 'get', path: `/admin/content/entries/${ANY_ID}`, permission: 'content.read' },
  { method: 'post', path: '/admin/content/entries', permission: 'content.write' },
  { method: 'put', path: `/admin/content/entries/${ANY_ID}/draft`, permission: 'content.write' },
  {
    method: 'post',
    path: `/admin/content/entries/${ANY_ID}/draft/discard`,
    permission: 'content.write',
  },
  {
    method: 'post',
    path: `/admin/content/entries/${ANY_ID}/publish`,
    permission: 'content.publish',
  },
  {
    method: 'post',
    path: `/admin/content/entries/${ANY_ID}/rollback`,
    permission: 'content.publish',
  },
  {
    method: 'post',
    path: `/admin/content/entries/${ANY_ID}/unpublish`,
    permission: 'content.publish',
  },
  // P10-13 part 1 (ADR-0099): read-only security view; every read answers 200 and is audited.
  { method: 'get', path: '/admin/security/overview', permission: 'security.read' },
  { method: 'get', path: '/admin/security/events', permission: 'security.read' },
  { method: 'get', path: '/admin/security/audit-chain', permission: 'security.read' },
];

/** An admin route that forgot its permission declaration. */
@AdminController('rbac-undeclared')
class UndeclaredAdminController {
  @Get()
  forgot(): { ok: true } {
    return { ok: true };
  }
}

describe('admin RBAC and step-up (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  let createApp: (typeof import('../src/app.factory.js'))['createApp'];
  let quietLogger: () => import('../src/common/logging/json-logger.js').JsonLogger;
  const http = () => request(app.getHttpServer());
  const cookie = (s: Session) => `__Host-admin_session=${s.token}`;

  function call(
    method: 'get' | 'post' | 'put' | 'delete',
    path: string,
    s: Session,
    body?: object,
  ): request.Test {
    const agent = http();
    let req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', cookie(s));
    if (method !== 'get') req = req.set('X-CSRF-Token', s.csrf);
    return body ? req.send(body) : req;
  }

  function rotated(res: request.Response): Session {
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no rotated cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  async function signIn(email: string, password = PASSWORD): Promise<Session> {
    const res = await http()
      .post('/api/v1/admin/auth/login')
      .set('X-Forwarded-For', freshIp())
      .send({ email, password })
      .expect(200);
    return rotated(res);
  }

  /** The code of the step after the factor's last accepted one (fresh, inside the window). */
  async function nextCode(adminId: string, secret: Buffer): Promise<string> {
    const factor = await db.adminMfaFactor.findFirstOrThrow({ where: { adminId, kind: 'totp' } });
    const last =
      factor.totpLastStep === null ? totpStep(Date.now()) - 1 : Number(factor.totpLastStep);
    return hotp(secret, Math.max(last + 1, totpStep(Date.now()) - 1));
  }

  /** An active admin of `role` with TOTP enrolled and an MFA-complete (fresh) session. */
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
    return { id, email, role, secret, session: rotated(res) };
  }

  /** Moves a session's sign-in, MFA and step-up times `minutes` into the past (stale step-up). */
  async function age(s: Session, minutes: number): Promise<void> {
    const count = await db.$executeRaw`
      UPDATE admin_sessions
         SET created_at = created_at - make_interval(mins => ${minutes}),
             mfa_verified_at = mfa_verified_at - make_interval(mins => ${minutes}),
             reauthenticated_at = reauthenticated_at - make_interval(mins => ${minutes})
       WHERE token_hash = ${sha256(s.token)}`;
    expect(count).toBe(1);
  }

  const auditOf = (action: string, targetAdminId?: string) =>
    db.adminAuditEvent.findMany({
      where: { action, ...(targetAdminId ? { targetAdminId } : {}) },
      orderBy: { occurredAt: 'asc' },
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}adminrbac`;
    process.env.TRUST_PROXY = '1';
    process.env.CORS_ORIGINS = WEB_ORIGIN;
    process.env.ADMIN_CORS_ORIGINS = ADMIN_ORIGIN;
    process.env.ADMIN_MFA_ENCRYPTION_KEY = ENCRYPTION_KEY;
    const { AppModule } = await import('../src/app.module.js');
    ({ createApp } = await import('../src/app.factory.js'));
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    quietLogger = () =>
      new JsonLogger({
        service: 'api',
        level: 'error',
        format: 'json',
        includeErrorMessages: false,
        write: () => undefined,
      });
    app = await createApp(AppModule, { logger: quietLogger() });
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

  describe('deny by default', () => {
    it('refuses to start with an admin route that declares no permission', async () => {
      const { AppModule } = await import('../src/app.module.js');
      @Module({ imports: [AppModule], controllers: [UndeclaredAdminController] })
      class UndeclaredModule {}
      const bad = await createApp(UndeclaredModule, { logger: quietLogger() });
      try {
        await expect(bad.init()).rejects.toThrow(
          /UndeclaredAdminController\.forgot: admin route declares no permission/,
        );
      } finally {
        await bad.close().catch(() => undefined);
      }
    }, 60_000);

    it('refuses an undeclared route at request time too, whatever the role', async () => {
      const owner = await createAdmin('owner', 'undeclared');
      const authenticator = app.get(AdminRequestAuthenticator);
      const req = {
        method: 'GET',
        headers: { cookie: cookie(owner.session) },
      } as unknown as IncomingMessage;
      const res = { setHeader: () => undefined } as unknown as ServerResponse;
      await expect(
        authenticator.authenticate(req, res, 'mfa', { permission: null, stepUp: false }),
      ).rejects.toMatchObject({ code: 'ADMIN_PERMISSION_DENIED' });
      await expect(
        authenticator.authenticate(req, res, 'mfa', { permission: 'self', stepUp: false }),
      ).resolves.toBeUndefined();
    });
  });

  describe('authorization matrix (role × endpoint)', () => {
    it('answers 403 ADMIN_PERMISSION_DENIED exactly where the role lacks the permission', async () => {
      const results: { role: string; route: string; denied: boolean }[] = [];
      const expected: typeof results = [];
      for (const role of ADMIN_ROLES) {
        const admin = await createAdmin(role, `matrix-${role}`);
        for (const route of MFA_ROUTES) {
          // A fresh step-up for every request, so only the permission decides.
          const res = await call(route.method, route.path, admin.session, {});
          const key = `${route.method.toUpperCase()} ${route.path}`;
          results.push({
            role,
            route: key,
            denied: res.status === 403 && res.body?.error?.code === 'ADMIN_PERMISSION_DENIED',
          });
          expected.push({
            role,
            route: key,
            denied:
              route.permission !== 'self' &&
              (!roleHasPermission(role, route.permission) ||
                (route.alsoNeeds !== undefined && !roleHasPermission(role, route.alsoNeeds))),
          });
          // Allowed requests never reach a change here: empty bodies fail validation, unknown ids
          // are 404 and the last factor cannot be removed.
          if (!expected.at(-1)!.denied) expect([200, 400, 404, 409]).toContain(res.status);
          if (res.status === 200 && route.path === '/admin/auth/step-up')
            admin.session = rotated(res);
        }
      }
      expect(results).toEqual(expected);
    }, 120_000);

    it('reports the permissions of the role in the session read, and none before MFA', async () => {
      const support = await createAdmin('support_admin', 'session-read');
      const res = await http()
        .get('/api/v1/admin/auth/session')
        .set('Cookie', cookie(support.session))
        .expect(200);
      expect(res.body.admin.role).toBe('support_admin');
      expect(res.body.permissions).toContain('users.read');
      expect(res.body.permissions).not.toContain('admins.read');
      expect(Date.parse(res.body.stepUpExpiresAt as string)).toBeGreaterThan(Date.now());
      const pre = await signIn(support.email);
      const before = await http().get('/api/v1/admin/auth/session').set('Cookie', cookie(pre));
      expect(before.body).toMatchObject({ admin: null, permissions: [], stepUpExpiresAt: null });
    });
  });

  describe('step-up', () => {
    it('requires a fresh verification for sensitive permissions, re-verified with TOTP', async () => {
      const owner = await createAdmin('owner', 'stepup');
      // Fresh right after MFA: a sensitive action works without a separate step-up.
      await call('post', '/admin/admins/invitations', owner.session, {
        email: uniqueEmail('stepup-invitee'),
        role: 'read_only_analyst',
      }).expect(201);

      // Six minutes later (window 5): sensitive actions need a step-up, ordinary ones do not.
      await age(owner.session, 6);
      const stale = await call('post', '/admin/admins/invitations', owner.session, {
        email: uniqueEmail('stepup-stale'),
        role: 'read_only_analyst',
      }).expect(403);
      expect(stale.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
      await call('get', '/admin/admins', owner.session).expect(200);
      // MFA changes are step-up too.
      const mfa = await call('post', '/admin/mfa/recovery-codes', owner.session).expect(403);
      expect(mfa.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');

      // A wrong code: refused, audited, still stale.
      const wrong = await call('post', '/admin/auth/step-up', owner.session, {
        code: hotp(owner.secret, totpStep(Date.now()) + 7),
      }).expect(401);
      expect(wrong.body.error.code).toBe('ADMIN_MFA_INVALID_CODE');

      // A valid code: rotated session, fresh again; the old token is dead.
      const old = owner.session;
      const stepped = await call('post', '/admin/auth/step-up', owner.session, {
        code: await nextCode(owner.id, owner.secret),
      }).expect(200);
      owner.session = rotated(stepped);
      expect(owner.session.token).not.toBe(old.token);
      expect(Date.parse(stepped.body.stepUpExpiresAt as string)).toBeGreaterThan(Date.now());
      await call('get', '/admin/admins', old).expect(401);
      await call('post', '/admin/admins/invitations', owner.session, {
        email: uniqueEmail('stepup-fresh'),
        role: 'read_only_analyst',
      }).expect(201);
      // The step-up never extends the session: same sign-in time and hard end.
      const rows = await db.adminSession.findMany({
        where: {
          adminId: owner.id,
          tokenHash: { in: [sha256(old.token), sha256(owner.session.token)] },
        },
        orderBy: { lastUsedAt: 'asc' },
      });
      expect(rows).toHaveLength(2);
      expect(rows[0]!.revokedReason).toBe('rotated');
      expect(rows[1]!.createdAt).toEqual(rows[0]!.createdAt);
      expect(rows[1]!.expiresAt).toEqual(rows[0]!.expiresAt);
      expect(rows[1]!.mfaVerifiedAt).toEqual(rows[0]!.mfaVerifiedAt);
      expect(rows[1]!.reauthenticatedAt).not.toBeNull();

      // The step-up itself expires too.
      await age(owner.session, 6);
      const expired = await call('post', `/admin/admins/${ANY_ID}/disable`, owner.session).expect(
        403,
      );
      expect(expired.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');

      const audit = await auditOf('admin.auth.step_up', owner.id);
      expect(audit.map((a) => a.outcome)).toEqual(['refused', 'success']);
      expect(audit[0]!.details).toMatchObject({ reason: 'invalid_code' });
    });

    it('a code cannot be replayed for step-up, and a password-only session cannot step up', async () => {
      const admin = await createAdmin('super_admin', 'stepup-replay');
      const code = await nextCode(admin.id, admin.secret);
      const first = await call('post', '/admin/auth/step-up', admin.session, { code }).expect(200);
      admin.session = rotated(first);
      await call('post', '/admin/auth/step-up', admin.session, { code }).expect(401);
      const pre = await signIn(admin.email);
      const res = await call('post', '/admin/auth/step-up', pre, { code: '000000' }).expect(403);
      expect(res.body.error.code).toBe('ADMIN_MFA_REQUIRED');
    });
  });

  describe('admin management', () => {
    it('invites through the single-use enrolment flow; the invitee signs in with their role', async () => {
      const owner = await createAdmin('owner', 'inviter');
      const email = uniqueEmail('invitee');
      const invited = await call('post', '/admin/admins/invitations', owner.session, {
        email,
        role: 'support_admin',
      }).expect(201);
      expect(invited.body.admin).toMatchObject({
        email,
        role: 'support_admin',
        status: 'pending',
        mfaEnrolled: false,
      });
      const token = invited.body.enrolmentToken as string;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const stored = await db.adminEnrolmentToken.findFirstOrThrow({
        where: { adminId: invited.body.admin.id },
      });
      expect(Buffer.from(stored.tokenHash).toString('latin1')).not.toContain(token);
      const identity = await db.adminIdentity.findUniqueOrThrow({
        where: { id: invited.body.admin.id },
      });
      expect(identity.passwordHash).toBeNull();

      // Same address again: refused.
      const dup = await call('post', '/admin/admins/invitations', owner.session, {
        email: email.toUpperCase(),
        role: 'content_admin',
      }).expect(409);
      expect(dup.body.error.code).toBe('ADMIN_EMAIL_IN_USE');

      // Re-issue: the first token stops working.
      const reissued = await call(
        'post',
        `/admin/admins/${invited.body.admin.id}/invitation`,
        owner.session,
      ).expect(200);
      const enrol = (t: string, path: string, body: object) =>
        http()
          .post(`/api/v1/admin/enrolment/${path}`)
          .set('X-Forwarded-For', freshIp())
          .send({ token: t, ...body });
      await enrol(token, 'start', { password: NEW_PASSWORD }).expect(401);
      const begun = await enrol(reissued.body.enrolmentToken as string, 'start', {
        password: NEW_PASSWORD,
      }).expect(200);
      const secret = base32Decode(begun.body.secret as string)!;
      await enrol(reissued.body.enrolmentToken as string, 'complete', {
        code: hotp(secret, totpStep(Date.now())),
      }).expect(200);

      const pre = await signIn(email, NEW_PASSWORD);
      const verified = await call('post', '/admin/mfa/verify', pre, {
        method: 'totp',
        code: await nextCode(invited.body.admin.id as string, secret),
      }).expect(200);
      const invitee = rotated(verified);
      const denied = await call('get', '/admin/admins', invitee).expect(403);
      expect(denied.body.error.code).toBe('ADMIN_PERMISSION_DENIED');

      // A role change applies on the invitee's next request (no new sign-in).
      await call('put', `/admin/admins/${invited.body.admin.id}/role`, owner.session, {
        role: 'super_admin',
      }).expect(200);
      await call('get', '/admin/admins', invitee).expect(200);

      // Disabling ends the invitee's sessions at once; re-enabling does not revive them.
      const disabled = await call(
        'post',
        `/admin/admins/${invited.body.admin.id}/disable`,
        owner.session,
      ).expect(200);
      expect(disabled.body.status).toBe('disabled');
      await call('get', '/admin/admins', invitee).expect(401);
      await call('post', `/admin/admins/${invited.body.admin.id}/enable`, owner.session).expect(
        200,
      );
      await call('get', '/admin/admins', invitee).expect(401);
      await signIn(email, NEW_PASSWORD);

      const actions = (
        await db.adminAuditEvent.findMany({
          where: { targetAdminId: invited.body.admin.id, actorAdminId: owner.id },
          orderBy: { occurredAt: 'asc' },
        })
      ).map((a) => `${a.action}:${a.outcome}`);
      expect(actions).toEqual([
        'admin.admins.invited:success',
        'admin.admins.invitation_reissued:success',
        'admin.admins.role_changed:success',
        'admin.admins.disabled:success',
        'admin.admins.enabled:success',
      ]);
      const roleChange = await auditOf('admin.admins.role_changed', invited.body.admin.id);
      expect(roleChange[0]!.details).toMatchObject({
        from: 'support_admin',
        to: 'super_admin',
        actorRole: 'owner',
      });
      // No audit record carries the token or a password.
      const all = dump(
        await db.adminAuditEvent.findMany({ where: { targetAdminId: invited.body.admin.id } }),
      );
      expect(all).not.toContain(token);
      expect(all).not.toContain(NEW_PASSWORD);
    });

    it('refuses role escalation (audited) and owner-only actions to everyone else', async () => {
      const owner = await createAdmin('owner', 'esc-owner');
      const superAdmin = await createAdmin('super_admin', 'esc-super');
      const peer = await createAdmin('super_admin', 'esc-peer');
      const billing = await createAdmin('billing_admin', 'esc-billing');

      const expectCode = async (res: request.Test, status: number, code: string) => {
        const r = await res.expect(status);
        expect(r.body.error.code).toBe(code);
      };
      const invite = (s: Session, role: string) =>
        call('post', '/admin/admins/invitations', s, { email: uniqueEmail('esc'), role });

      await expectCode(invite(superAdmin.session, 'super_admin'), 403, 'ADMIN_ROLE_ESCALATION');
      await expectCode(invite(superAdmin.session, 'owner'), 403, 'ADMIN_ROLE_ESCALATION');
      await expectCode(invite(owner.session, 'owner'), 403, 'ADMIN_ROLE_ESCALATION');
      await expectCode(
        invite(billing.session, 'read_only_analyst'),
        403,
        'ADMIN_PERMISSION_DENIED',
      );
      await invite(superAdmin.session, 'billing_admin').expect(201);
      await invite(owner.session, 'super_admin').expect(201);

      // Role changes are owner only.
      await expectCode(
        call('put', `/admin/admins/${billing.id}/role`, superAdmin.session, {
          role: 'read_only_analyst',
        }),
        403,
        'ADMIN_PERMISSION_DENIED',
      );
      // Nobody becomes Owner over HTTP.
      await expectCode(
        call('put', `/admin/admins/${superAdmin.id}/role`, owner.session, { role: 'owner' }),
        403,
        'ADMIN_ROLE_ESCALATION',
      );
      // A super admin cannot disable a peer, itself or an Owner; it can disable below it.
      for (const target of [peer.id, superAdmin.id, owner.id]) {
        await expectCode(
          call('post', `/admin/admins/${target}/disable`, superAdmin.session),
          403,
          'ADMIN_ROLE_ESCALATION',
        );
      }
      await call('post', `/admin/admins/${billing.id}/disable`, superAdmin.session).expect(200);
      await call('post', `/admin/admins/${billing.id}/enable`, superAdmin.session).expect(200);

      // Refusals were recorded.
      const refused = await db.adminAuditEvent.findMany({
        where: {
          actorAdminId: superAdmin.id,
          outcome: 'refused',
          action: { startsWith: 'admin.admins.' },
        },
      });
      expect(refused.map((r) => r.action).sort()).toEqual([
        'admin.admins.disabled',
        'admin.admins.disabled',
        'admin.admins.disabled',
        'admin.admins.invited',
        'admin.admins.invited',
      ]);
      expect(
        refused.every((r) => (r.details as { reason?: string }).reason === 'role_escalation'),
      ).toBe(true);
      // The owner-only route refused by permission is audited as an access denial (P10-05).
      const denied = await db.adminAuditEvent.findMany({
        where: { actorAdminId: superAdmin.id, action: 'admin.access.denied' },
      });
      expect(denied.map((r) => (r.details as { permission?: string }).permission)).toContain(
        'admins.roles.change',
      );
      // Unknown target: 404.
      await expectCode(
        call('post', `/admin/admins/${ANY_ID}/disable`, owner.session),
        404,
        'NOT_FOUND',
      );
    });

    describe('last Owner', () => {
      beforeAll(async () => {
        // Earlier files leave active Owners behind; this block needs a database whose only
        // active Owners are the ones it creates.
        await db.adminIdentity.updateMany({
          where: { role: 'owner', status: 'active' },
          data: { status: 'disabled' },
        });
      });

      it('cannot demote or disable the last active Owner, also not itself (audited)', async () => {
        const owner = await createAdmin('owner', 'last-owner');
        const demote = await call('put', `/admin/admins/${owner.id}/role`, owner.session, {
          role: 'super_admin',
        }).expect(409);
        expect(demote.body.error.code).toBe('ADMIN_LAST_OWNER');
        const disable = await call(
          'post',
          `/admin/admins/${owner.id}/disable`,
          owner.session,
        ).expect(409);
        expect(disable.body.error.code).toBe('ADMIN_LAST_OWNER');
        const still = await db.adminIdentity.findUniqueOrThrow({ where: { id: owner.id } });
        expect(still).toMatchObject({ role: 'owner', status: 'active' });
        const audit = await db.adminAuditEvent.findMany({
          where: { targetAdminId: owner.id, outcome: 'refused' },
        });
        expect(audit.map((a) => (a.details as { reason: string }).reason)).toEqual([
          'last_owner',
          'last_owner',
        ]);

        // With a second active Owner the first may step down — and then the second is last.
        const second = await createAdmin('owner', 'second-owner');
        await call('put', `/admin/admins/${owner.id}/role`, owner.session, {
          role: 'super_admin',
        }).expect(200);
        // The demoted admin lost owner-only permissions on its next request.
        const lost = await call('put', `/admin/admins/${second.id}/role`, owner.session, {
          role: 'super_admin',
        }).expect(403);
        expect(lost.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
        await call('post', `/admin/admins/${second.id}/disable`, second.session).expect(409);
        // Clean up: back to one Owner per test.
        await db.adminIdentity.update({ where: { id: second.id }, data: { status: 'disabled' } });
      });

      it('two Owners disabling each other at once: exactly one wins, one Owner remains', async () => {
        const a = await createAdmin('owner', 'race-a');
        const b = await createAdmin('owner', 'race-b');
        const [ra, rb] = await Promise.all([
          call('post', `/admin/admins/${b.id}/disable`, a.session),
          call('post', `/admin/admins/${a.id}/disable`, b.session),
        ]);
        // The loser is refused: its session was revoked before it was read (401), or it waited on
        // the lock and was re-read as disabled (403), or found no other active Owner (409).
        const statuses = [ra.status, rb.status];
        expect(statuses.filter((s) => s === 200)).toHaveLength(1);
        expect([401, 403, 409]).toContain(statuses.find((s) => s !== 200));
        const active = await db.adminIdentity.count({
          where: { id: { in: [a.id, b.id] }, status: 'active' },
        });
        expect(active).toBe(1);
      });
    });
  });

  describe('customer domain', () => {
    it('a customer session still never reaches the admin management API', async () => {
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
      for (const route of MFA_ROUTES) {
        const agent = http();
        const res = await agent[route.method](`/api/v1${route.path}`)
          .set('X-Forwarded-For', freshIp())
          .set('Cookie', `__Host-session=${token}`)
          .set('X-CSRF-Token', login.body.csrfToken as string)
          .send({});
        expect({ route: route.path, status: res.status, code: res.body?.error?.code }).toEqual({
          route: route.path,
          status: 401,
          code: 'UNAUTHENTICATED',
        });
      }
      // And the same address as an admin is an unrelated principal: no admin row was created.
      expect(await db.adminIdentity.count({ where: { email } })).toBe(0);
    });
  });
});
