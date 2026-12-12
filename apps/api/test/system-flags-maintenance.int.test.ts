import 'reflect-metadata';
import { createHash } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { systemStatusResponseSchema } from '../src/modules/system/system.schemas.js';
import { waitForRedisReady } from './integration/app-readiness.js';

// Integration (backlog P10-12 part 1, ADR-0091): module switches and maintenance mode through the
// whole app on a real PostgreSQL and Redis — switch a module off → its API answers 503
// FEATURE_UNAVAILABLE while every row is kept → switch it back on → the same data is served;
// core modules refused (409, audited); maintenance → customers get 503 MAINTENANCE (+ Retry-After,
// notice) while the admin API, health and the status keep working; permission and step-up
// refusals; audit records with before / after; a customer session never reaches the admin API;
// the cache is invalidated on change (Redis) and the stored rows are the source of truth.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const CUSTOMER_PASSWORD = 'correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5a).toString('base64');
const ZONE = 'Asia/Tehran';

let seq = 0;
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
  cookie: string;
  csrf: string;
}

describe('module switches and maintenance mode (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  let redisGet: (key: string) => Promise<string | null>;
  const http = () => request(app.getHttpServer());
  const cacheKey = `${keyPrefix}sys:status:v1`;

  function admin(method: 'get' | 'put' | 'post', path: string, s: AdminSession) {
    const agent = http();
    let req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', `__Host-admin_session=${s.token}`);
    if (method !== 'get') req = req.set('X-CSRF-Token', s.csrf);
    return req;
  }

  function customer(method: 'get' | 'post' | 'patch', path: string, who: Customer) {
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

  async function createAdmin(role: AdminRole, label: string): Promise<Admin> {
    const email = `sys.${label}.${Date.now()}.${++seq}@example.test`;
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
    const email = `sys.customer.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password: CUSTOMER_PASSWORD, locale: 'fa', timezone: ZONE })
      .expect(202);
    const res = await http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password: CUSTOMER_PASSWORD })
      .expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    return { id, cookie, csrf: res.body.csrfToken as string };
  }

  const status = async () => {
    const res = await http().get('/api/v1/system/status').set('X-Forwarded-For', freshIp());
    expect(res.status).toBe(200);
    return systemStatusResponseSchema.parse(res.body);
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}sysflags`;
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
    redisGet = (key) => connection.client.get(key);
    const { PasswordHasher } = await import('../src/modules/identity/index.js');
    const hasher = app.get(PasswordHasher);
    hashPassword = (password) => hasher.hash(password);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  afterAll(async () => {
    // Leave the shared run database as every other file expects it: defaults, no maintenance.
    if (db) {
      await db.featureFlag.deleteMany();
      await db.systemMaintenance.update({
        where: { id: 1 },
        data: {
          enabled: false,
          messageEn: null,
          messageFa: null,
          retryAfterSeconds: null,
          startedAt: null,
        },
      });
    }
    if (app) {
      const { SystemStatusService } = await import('../src/modules/system/index.js');
      await app.get(SystemStatusService).invalidate();
      await app.close();
    }
    await db?.$disconnect();
    for (const key of [
      'TRUST_PROXY',
      'CORS_ORIGINS',
      'ADMIN_CORS_ORIGINS',
      'ADMIN_MFA_ENCRYPTION_KEY',
    ])
      delete process.env[key];
  });

  it('starts at the registry defaults: every module on, no maintenance', async () => {
    const body = await status();
    expect(body.maintenance).toEqual({
      active: false,
      message: null,
      retryAfterSeconds: null,
      since: null,
    });
    expect(Object.values(body.modules).every(Boolean)).toBe(true);
    const row = await db.systemMaintenance.findUniqueOrThrow({ where: { id: 1 } });
    expect(row.enabled).toBe(false);
    expect(await db.featureFlag.count()).toBe(0);
  });

  it('switch off → 503 FEATURE_UNAVAILABLE, data kept → switch on → same data served', async () => {
    const owner = await createAdmin('owner', 'toggle');
    const who = await signedUp('toggle');
    const created = await customer('post', '/journal/entries', who)
      .send({ entryDate: '2026-11-20', body: 'A private entry that must survive', mood: 4 })
      .expect(201);
    const entryId = created.body.id as string;
    const before = await customer('get', '/journal/entries', who).expect(200);
    const beforeRows = await db.journalEntry.findMany({ where: { userId: who.id } });

    // Prime the cache, then switch off: the change is visible at once (cache invalidated).
    await status();
    expect(await redisGet(cacheKey)).not.toBeNull();
    const off = await admin('put', '/admin/system/modules/journal', owner.session)
      .send({ enabled: false })
      .expect(200);
    expect(off.body).toMatchObject({
      key: 'journal',
      core: false,
      enabled: false,
      defaultEnabled: true,
    });
    expect(await redisGet(cacheKey)).toBeNull();
    expect((await status()).modules.journal).toBe(false);

    for (const [method, path] of [
      ['get', '/journal/entries'],
      ['get', `/journal/entries/${entryId}`],
      ['post', '/journal/entries'],
      ['get', '/journal/tags'],
    ] as const) {
      const res = await customer(method, path, who).send(
        method === 'post' ? { body: 'x' } : undefined,
      );
      expect(res.status, `${method} ${path}`).toBe(503);
      expect(res.body.error.code).toBe('FEATURE_UNAVAILABLE');
      expect(res.body.error.details).toEqual({ module: 'journal' });
    }
    // Signed out gets the same answer (the guard runs before authentication, reveals nothing).
    const anon = await http()
      .get('/api/v1/journal/entries')
      .set('X-Forwarded-For', freshIp())
      .expect(503);
    expect(anon.body.error.code).toBe('FEATURE_UNAVAILABLE');
    // Core modules keep working.
    await customer('get', '/habits', who).expect(200);
    await customer('get', '/account/profile', who).expect(200);
    await customer('get', '/auth/session', who).expect(200);
    // Every row is kept, untouched.
    expect(await db.journalEntry.findMany({ where: { userId: who.id } })).toEqual(beforeRows);

    await admin('put', '/admin/system/modules/journal', owner.session)
      .send({ enabled: true })
      .expect(200);
    const after = await customer('get', '/journal/entries', who).expect(200);
    expect(after.body).toEqual(before.body);

    const audit = await db.adminAuditEvent.findMany({
      where: { action: 'admin.system.module_changed', targetId: 'journal', actorAdminId: owner.id },
      orderBy: { seq: 'asc' },
    });
    expect(audit.map((a) => [a.outcome, a.targetType, a.before, a.after])).toEqual([
      [
        'success',
        'system_module',
        { enabled: true, stored: false },
        { enabled: false, stored: true },
      ],
      [
        'success',
        'system_module',
        { enabled: false, stored: true },
        { enabled: true, stored: true },
      ],
    ]);
    expect(audit[0]!.actorSessionId).not.toBeNull();
    expect(audit[0]!.hash).not.toBeNull();
  });

  it('payments off blocks starting a payment only; plans and history stay available', async () => {
    const owner = await createAdmin('owner', 'payments');
    const who = await signedUp('payments');
    await admin('put', '/admin/system/modules/payments', owner.session)
      .send({ enabled: false })
      .expect(200);
    try {
      const options = await customer('get', '/billing/checkout/options', who);
      expect(options.status).toBe(503);
      expect(options.body.error.code).toBe('FEATURE_UNAVAILABLE');
      await customer('get', '/billing/payments', who).expect(200);
      await customer('get', '/plans', who).expect(200);
    } finally {
      await admin('put', '/admin/system/modules/payments', owner.session)
        .send({ enabled: true })
        .expect(200);
    }
  });

  it('core modules and unknown keys are refused; the refusal is audited', async () => {
    const owner = await createAdmin('owner', 'core');
    for (const key of ['habits', 'check_ins', 'reminders', 'account']) {
      const res = await admin('put', `/admin/system/modules/${key}`, owner.session)
        .send({ enabled: false })
        .expect(409);
      expect(res.body.error.code).toBe('SYSTEM_MODULE_LOCKED');
    }
    const unknown = await admin('put', '/admin/system/modules/teleport', owner.session)
      .send({ enabled: false })
      .expect(400);
    expect(unknown.body.error.code).toBe('VALIDATION_FAILED');
    await admin('put', '/admin/system/modules/goals', owner.session)
      .send({ enabled: 'no' })
      .expect(400);
    expect(await db.featureFlag.count({ where: { key: { in: ['habits', 'teleport'] } } })).toBe(0);
    const refused = await db.adminAuditEvent.findMany({
      where: { action: 'admin.system.module_changed', outcome: 'refused', actorAdminId: owner.id },
    });
    expect(refused.map((r) => r.targetId).sort()).toEqual([
      'account',
      'check_ins',
      'habits',
      'reminders',
    ]);
    expect(refused.every((r) => (r.details as { reason?: string }).reason === 'core_module')).toBe(
      true,
    );

    const list = await admin('get', '/admin/system/modules', owner.session).expect(200);
    const habits = (list.body.items as { key: string; core: boolean; enabled: boolean }[]).find(
      (i) => i.key === 'habits',
    );
    expect(habits).toEqual(expect.objectContaining({ core: true, enabled: true }));
  });

  it('maintenance: customers 503 (Retry-After, notice); admin, health and status keep working', async () => {
    const owner = await createAdmin('owner', 'maint');
    const who = await signedUp('maint');
    const on = await admin('put', '/admin/system/maintenance', owner.session)
      .send({
        enabled: true,
        message: {
          en: 'Upgrading the database. Back by 10:00 UTC.',
          fa: 'در حال به‌روزرسانی هستیم.',
        },
        retryAfterSeconds: 900,
      })
      .expect(200);
    expect(on.body).toMatchObject({ enabled: true, retryAfterSeconds: 900 });
    expect(Date.parse(on.body.startedAt as string)).toBeGreaterThan(Date.now() - 60_000);
    try {
      for (const [method, path] of [
        ['get', '/habits'],
        ['get', '/auth/session'],
        ['post', '/habits'],
        ['get', '/journal/entries'],
      ] as const) {
        const res = await customer(method, path, who).send(
          method === 'post' ? { name: 'x' } : undefined,
        );
        expect(res.status, `${method} ${path}`).toBe(503);
        expect(res.body.error.code).toBe('MAINTENANCE');
        expect(res.headers['retry-after']).toBe('900');
        expect(res.body.error.details).toEqual({
          message: {
            en: 'Upgrading the database. Back by 10:00 UTC.',
            fa: 'در حال به‌روزرسانی هستیم.',
          },
          retryAfterSeconds: 900,
        });
      }
      // Sign-in too (no customer can start a session during maintenance).
      const login = await http()
        .post('/api/v1/auth/login')
        .set('X-Forwarded-For', freshIp())
        .set('Origin', WEB_ORIGIN)
        .send({ email: 'nobody@example.test', password: CUSTOMER_PASSWORD })
        .expect(503);
      expect(login.body.error.code).toBe('MAINTENANCE');
      // Health and the status answer.
      await http().get('/api/v1/health').set('X-Forwarded-For', freshIp()).expect(200);
      const body = await status();
      expect(body.maintenance).toMatchObject({ active: true, retryAfterSeconds: 900 });
      expect(body.maintenance.message?.fa).toBe('در حال به‌روزرسانی هستیم.');
      // The admin API keeps working, including other writes.
      await admin('get', '/admin/system/modules', owner.session).expect(200);
      await admin('get', '/admin/audit-events', owner.session).expect(200);
      // A change while on keeps the start time.
      const again = await admin('put', '/admin/system/maintenance', owner.session)
        .send({ enabled: true, message: { en: 'Almost done' } })
        .expect(200);
      expect(again.body.startedAt).toBe(on.body.startedAt);
      expect(again.body.retryAfterSeconds).toBeNull();
      const noHeader = await customer('get', '/habits', who).expect(503);
      expect(noHeader.headers['retry-after']).toBeUndefined();
      expect(noHeader.body.error.details).toEqual({
        message: { en: 'Almost done', fa: null },
        retryAfterSeconds: null,
      });
    } finally {
      const off = await admin('put', '/admin/system/maintenance', owner.session)
        .send({ enabled: false })
        .expect(200);
      expect(off.body).toMatchObject({
        enabled: false,
        message: { en: null, fa: null },
        startedAt: null,
      });
    }
    await customer('get', '/habits', who).expect(200);
    expect((await status()).maintenance.active).toBe(false);

    const audit = await db.adminAuditEvent.findMany({
      where: { action: 'admin.system.maintenance_changed', actorAdminId: owner.id },
      orderBy: { seq: 'asc' },
    });
    expect(audit).toHaveLength(3);
    expect(audit[0]).toMatchObject({
      outcome: 'success',
      targetType: 'system_maintenance',
      targetId: 'maintenance',
      before: { enabled: false, messageEn: null, messageFa: null, retryAfterSeconds: null },
      after: expect.objectContaining({ enabled: true, retryAfterSeconds: 900 }),
    });
    expect(audit[2]).toMatchObject({
      before: expect.objectContaining({ enabled: true }),
      after: { enabled: false, messageEn: null, messageFa: null, retryAfterSeconds: null },
    });
  });

  it('refuses without the permission, without a fresh step-up, and to a customer session', async () => {
    const support = await createAdmin('support_admin', 'perm');
    const denied = await admin('put', '/admin/system/modules/goals', support.session)
      .send({ enabled: false })
      .expect(403);
    expect(denied.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
    await admin('get', '/admin/system/modules', support.session).expect(403);
    await admin('put', '/admin/system/maintenance', support.session)
      .send({ enabled: true })
      .expect(403);

    const analyst = await createAdmin('read_only_analyst', 'perm');
    await admin('get', '/admin/system/maintenance', analyst.session).expect(403);

    // Super Admin holds both write permissions, but only with a fresh step-up.
    const superAdmin = await createAdmin('super_admin', 'stepup');
    await admin('get', '/admin/system/modules', superAdmin.session).expect(200);
    await staleStepUp(superAdmin.session);
    const stale = await admin('put', '/admin/system/modules/goals', superAdmin.session)
      .send({ enabled: false })
      .expect(403);
    expect(stale.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
    const staleMaint = await admin('put', '/admin/system/maintenance', superAdmin.session)
      .send({ enabled: true })
      .expect(403);
    expect(staleMaint.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
    // Nothing changed.
    expect(await db.featureFlag.findUnique({ where: { key: 'goals' } })).toBeNull();
    expect((await db.systemMaintenance.findUniqueOrThrow({ where: { id: 1 } })).enabled).toBe(
      false,
    );
    expect((await status()).modules.goals).toBe(true);

    // A customer session never reaches the admin API.
    const who = await signedUp('admin-probe');
    for (const [method, path] of [
      ['get', '/admin/system/modules'],
      ['put', '/admin/system/modules/goals'],
      ['put', '/admin/system/maintenance'],
    ] as const) {
      const agent = http();
      const res = await agent[method](`/api/v1${path}`)
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', who.cookie)
        .set('X-CSRF-Token', who.csrf)
        .send({ enabled: false });
      expect(res.status, `${method} ${path}`).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHENTICATED');
    }
    expect(await db.featureFlag.findUnique({ where: { key: 'goals' } })).toBeNull();
  });

  it('a stale cache entry is replaced from the database after a change (stored rows win)', async () => {
    const owner = await createAdmin('owner', 'cache');
    await status();
    // A direct write (as by an operator outside the API) shows after invalidation or TTL; the API
    // path always invalidates.
    await admin('put', '/admin/system/modules/focus', owner.session)
      .send({ enabled: false })
      .expect(200);
    expect(JSON.parse((await redisGet(cacheKey)) ?? 'null')).toBeNull();
    expect((await status()).modules.focus).toBe(false);
    const cached = JSON.parse((await redisGet(cacheKey))!) as { modules: Record<string, boolean> };
    expect(cached.modules.focus).toBe(false);
    await admin('put', '/admin/system/modules/focus', owner.session)
      .send({ enabled: true })
      .expect(200);
    expect((await status()).modules.focus).toBe(true);
  });
});
