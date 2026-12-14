import 'reflect-metadata';
import { createHash, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P10-09 part 1, ADR-0096): the admin AI console through the whole app on a
// real PostgreSQL and Redis — the configuration view (provider configured / key configured yes-no,
// never the key), runtime overrides that take effect on the next customer AI call without a
// restart (global daily quota, provider off, model among the configured options), step-up, audit
// before / after with replay-safe request keys, aggregate-only usage views with no conversation
// content and no user identifiers, per-account counts by id (needs `users.read` too, audited),
// prompt version activation, permission refusals per role and a customer session refused (401).
// The fake provider runs in-process: no network, nothing is spent.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const CUSTOMER_PASSWORD = 'correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5c).toString('base64');
const KEY_SENTINEL = 'sk-admin-ai-int-SENTINEL-0123456789abcdef';
const CONTENT_SENTINEL = 'PRIVATE-COACH-MESSAGE-sentinel-7c1e';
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
  return `100.69.${Math.floor(n / 250)}.${(n % 250) + 1}`;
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

interface Customer {
  id: string;
  cookie: string;
  csrf: string;
}

const RESET_SQL = `UPDATE ai_runtime_settings SET provider_enabled = true, model = NULL,
  quota_daily_requests = NULL, quota_daily_tokens = NULL, quota_monthly_requests = NULL,
  quota_monthly_tokens = NULL, rate_per_minute = NULL, budget_monthly_micros = NULL WHERE id = 1`;

describe('admin AI console (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let hashPassword: (password: string) => Promise<string>;
  const http = () => request(app.getHttpServer());
  const sessions = new Map<AdminRole, AdminSession>();

  function admin(method: 'get' | 'put' | 'post', path: string, s: AdminSession) {
    const agent = http();
    let req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', `__Host-admin_session=${s.token}`);
    if (method !== 'get') req = req.set('X-CSRF-Token', s.csrf);
    return req;
  }

  function customer(method: 'get' | 'post' | 'put', path: string, who: Customer) {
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

  async function createAdmin(role: AdminRole): Promise<AdminSession> {
    const email = `ai.${role}.${Date.now()}.${++seq}@example.test`;
    await db.adminIdentity.create({
      data: { email, role, status: 'active', passwordHash: await hashPassword(PASSWORD) },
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
    return rotated(res);
  }

  const as = (role: AdminRole) => sessions.get(role)!;

  async function staleStepUp(s: AdminSession): Promise<void> {
    await db.$executeRaw`
      UPDATE admin_sessions
         SET created_at = created_at - make_interval(mins => 30),
             mfa_verified_at = mfa_verified_at - make_interval(mins => 30),
             reauthenticated_at = reauthenticated_at - make_interval(mins => 30)
       WHERE token_hash = ${sha256(s.token)}`;
  }

  async function signedUp(label: string): Promise<Customer> {
    const email = `ai-admin.customer.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password: CUSTOMER_PASSWORD, locale: 'en', timezone: 'Asia/Tehran' })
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

  /** A customer opted in to the coach with one conversation; returns a message sender. */
  async function coachUser(label: string) {
    const who = await signedUp(label);
    await customer('put', '/ai/settings', who)
      .send({ enabled: true, consent: true, sources: {} })
      .expect(200);
    const convo = await customer('post', '/ai/conversations', who).send({}).expect(201);
    const send = () =>
      customer('post', `/ai/conversations/${convo.body.id as string}/messages`, who).send({
        content: CONTENT_SENTINEL,
      });
    return { who, send };
  }

  const config = (over: Record<string, unknown> = {}) => ({
    providerEnabled: true,
    model: null,
    limits: { dailyRequests: null, dailyTokens: null, monthlyRequests: null, monthlyTokens: null },
    ratePerMinute: null,
    budgetMonthlyMicros: null,
    reason: 'Adjust AI limits for the launch',
    requestKey: randomUUID(),
    ...over,
  });

  const auditOf = (action: string, attemptId: string) =>
    db.$queryRaw<
      {
        outcome: string;
        actor_admin_id: string | null;
        before: Record<string, unknown> | null;
        after: Record<string, unknown> | null;
        details: Record<string, unknown>;
      }[]
    >`SELECT outcome, actor_admin_id, before, after, details FROM admin_audit_events
       WHERE action = ${action} AND details ->> 'attemptId' = ${attemptId} ORDER BY seq`;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}adminai`;
    process.env.TRUST_PROXY = '1';
    process.env.CORS_ORIGINS = WEB_ORIGIN;
    process.env.ADMIN_CORS_ORIGINS = ADMIN_ORIGIN;
    process.env.ADMIN_MFA_ENCRYPTION_KEY = ENCRYPTION_KEY;
    process.env.AI_PROVIDER = 'fake';
    process.env.AI_MODEL_OPTIONS = 'fake-2';
    process.env.AI_API_KEY = KEY_SENTINEL;
    process.env.AI_RATE_LIMIT_PER_MINUTE = '1000';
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
    await db.$executeRawUnsafe(RESET_SQL);
    for (const role of ROLES) sessions.set(role, await createAdmin(role));
  }, 120_000);

  afterAll(async () => {
    // The settings row is a singleton shared by every test file: leave it at the environment.
    await db?.$executeRawUnsafe(RESET_SQL);
    if (app) await app.close();
    await db?.$disconnect();
    for (const key of [
      'TRUST_PROXY',
      'CORS_ORIGINS',
      'ADMIN_CORS_ORIGINS',
      'ADMIN_MFA_ENCRYPTION_KEY',
      'AI_PROVIDER',
      'AI_MODEL_OPTIONS',
      'AI_API_KEY',
      'AI_RATE_LIMIT_PER_MINUTE',
    ])
      delete process.env[key];
  });

  describe('access', () => {
    it('a customer session never reaches the admin AI API (401)', async () => {
      const who = await signedUp('customer401');
      for (const [method, path] of [
        ['get', '/admin/ai/config'],
        ['put', '/admin/ai/config'],
        ['get', '/admin/ai/usage'],
        ['get', `/admin/ai/users/${who.id}/usage`],
        ['get', '/admin/ai/prompts'],
        ['post', '/admin/ai/prompts/coach.chat/activate'],
      ] as const) {
        // Like a script would: the customer cookie and CSRF token, no browser Origin.
        const agent = http();
        const res = await agent[method](`/api/v1${path}`)
          .set('X-Forwarded-For', freshIp())
          .set('Cookie', who.cookie)
          .set('X-CSRF-Token', who.csrf)
          .send({});
        expect({ path, status: res.status, code: res.body?.error?.code }).toEqual({
          path,
          status: 401,
          code: 'UNAUTHENTICATED',
        });
      }
    });

    it('reads need ai.read, writes ai.config.write: refusals per role', async () => {
      const readers = new Set<AdminRole>(['owner', 'super_admin', 'read_only_analyst']);
      const writers = new Set<AdminRole>(['owner', 'super_admin']);
      for (const role of ROLES) {
        const read = await admin('get', '/admin/ai/config', as(role));
        expect({ role, status: read.status }).toEqual({
          role,
          status: readers.has(role) ? 200 : 403,
        });
        if (!readers.has(role)) expect(read.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
        const write = await admin('put', '/admin/ai/config', as(role)).send({});
        // Writers reach validation (400, empty body); everyone else is refused first.
        expect({ role, status: write.status }).toEqual({
          role,
          status: writers.has(role) ? 400 : 403,
        });
      }
    });

    it('a write needs a fresh step-up (403 ADMIN_STEP_UP_REQUIRED), nothing stored', async () => {
      const stale = await createAdmin('super_admin');
      await staleStepUp(stale);
      const before = await db.aiRuntimeSettings.findUniqueOrThrow({ where: { id: 1 } });
      const res = await admin('put', '/admin/ai/config', stale)
        .send(config({ providerEnabled: false }))
        .expect(403);
      expect(res.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
      const after = await db.aiRuntimeSettings.findUniqueOrThrow({ where: { id: 1 } });
      expect(after.providerEnabled).toBe(before.providerEnabled);
      await admin('post', '/admin/ai/prompts/coach.chat/activate', stale)
        .send({ version: 1, reason: 'roll back', requestKey: randomUUID() })
        .expect(403);
    });
  });

  describe('configuration', () => {
    it('shows provider, key configured yes / no only, model options, limits and kill switch', async () => {
      const res = await admin('get', '/admin/ai/config', as('read_only_analyst')).expect(200);
      expect(res.body.provider).toEqual({
        id: 'fake',
        configured: true,
        apiKeyConfigured: true,
        adminEnabled: true,
        enabled: true,
      });
      expect(res.body.model).toEqual({
        effective: 'fake-1',
        environment: 'fake-1',
        override: null,
        options: ['fake-1', 'fake-2'],
      });
      expect(res.body.limits.dailyRequests).toEqual({
        effective: 50,
        environment: 50,
        override: null,
      });
      expect(res.body.ratePerMinute).toEqual({
        effective: 1000,
        environment: 1000,
        override: null,
      });
      expect(res.body.budgetMonthlyMicros).toEqual({
        effective: null,
        environment: null,
        override: null,
      });
      expect(res.body.killSwitch).toEqual({ module: 'ai_coach', enabled: true });
      expect(res.body.planQuotas).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ planKey: 'free', monthlyRequests: expect.any(Number) }),
        ]),
      );
      const raw = JSON.stringify(res.body) + JSON.stringify(res.headers);
      expect(raw).not.toContain(KEY_SENTINEL);
      expect(raw).not.toContain('sk-');
    });

    it('a lower global daily quota applies to the next customer call, audited and replay-safe', async () => {
      const { send } = await coachUser('quota');
      await send().expect(201);
      const key = randomUUID();
      const body = config({
        limits: {
          dailyRequests: 2,
          dailyTokens: null,
          monthlyRequests: null,
          monthlyTokens: null,
        },
        requestKey: key,
      });
      const res = await admin('put', '/admin/ai/config', as('owner')).send(body).expect(200);
      expect(res.body.changed).toBe(true);
      expect(res.body.config.limits.dailyRequests).toEqual({
        effective: 2,
        environment: 50,
        override: 2,
      });
      await send().expect(201);
      const refused = await send().expect(429);
      expect(refused.body.error.code).toBe('AI_QUOTA_EXCEEDED');
      expect(refused.body.error.details.limit).toBe('daily_requests');

      // Same request key again: no second change, no second record.
      const replay = await admin('put', '/admin/ai/config', as('owner')).send(body).expect(200);
      expect(replay.body.changed).toBe(false);
      const records = await auditOf('admin.ai.config_changed', key);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        outcome: 'success',
        before: { dailyRequests: null, providerEnabled: true },
        after: { dailyRequests: 2, providerEnabled: true, dailyTokens: null },
        details: { changed: true, reason: 'Adjust AI limits for the launch' },
      });

      // Back to the environment value: the customer can call again (same day, limit 50).
      await admin('put', '/admin/ai/config', as('owner')).send(config()).expect(200);
      await send().expect(201);
    });

    it('switching the provider off refuses every AI call at once; on again restores it', async () => {
      const { who, send } = await coachUser('off');
      await admin('put', '/admin/ai/config', as('super_admin'))
        .send(config({ providerEnabled: false }))
        .expect(200);
      const refused = await send().expect(503);
      expect(refused.body.error).toMatchObject({
        code: 'AI_UNAVAILABLE',
        details: { reason: 'disabled_by_admin' },
      });
      expect((await customer('get', '/ai/status', who).expect(200)).body).toEqual({
        enabled: false,
        provider: 'fake',
      });
      // Nothing was recorded for the refused call.
      expect(await db.aiUsageEvent.count({ where: { userId: who.id } })).toBe(0);
      await admin('put', '/admin/ai/config', as('super_admin')).send(config()).expect(200);
      await send().expect(201);
      expect((await customer('get', '/ai/status', who).expect(200)).body.enabled).toBe(true);
    });

    it('a model can be chosen only among the configured options; the next call uses it', async () => {
      const key = randomUUID();
      const bad = await admin('put', '/admin/ai/config', as('owner'))
        .send(config({ model: 'gpt-unconfigured', requestKey: key }))
        .expect(400);
      expect(bad.body.error.code).toBe('VALIDATION_FAILED');
      expect(bad.body.error.details.issues[0]).toMatchObject({
        field: 'body.model',
        code: 'model_not_configured',
      });
      expect((await auditOf('admin.ai.config_changed', key)).map((r) => r.outcome)).toEqual([
        'refused',
      ]);
      expect((await db.aiRuntimeSettings.findUniqueOrThrow({ where: { id: 1 } })).model).toBeNull();

      const { who, send } = await coachUser('model');
      await admin('put', '/admin/ai/config', as('owner'))
        .send(config({ model: 'fake-2' }))
        .expect(200);
      await send().expect(201);
      const events = await db.aiUsageEvent.findMany({ where: { userId: who.id } });
      expect(events.map((e) => e.model)).toEqual(['fake-2']);
      await admin('put', '/admin/ai/config', as('owner')).send(config()).expect(200);
    });

    it('never accepts a key or any unknown field in the body', async () => {
      await admin('put', '/admin/ai/config', as('owner'))
        .send({ ...config(), apiKey: KEY_SENTINEL })
        .expect(400);
      const raw = JSON.stringify(
        await db.$queryRaw`SELECT * FROM ai_runtime_settings`,
        (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v),
      );
      expect(raw).not.toContain(KEY_SENTINEL);
    });
  });

  describe('usage', () => {
    it('aggregates only: counts and tokens, no user id, no conversation content', async () => {
      const { send } = await coachUser('usage');
      await send().expect(201);
      const res = await admin('get', '/admin/ai/usage?days=1', as('read_only_analyst')).expect(200);
      expect(res.body.days).toBe(1);
      expect(res.body.daily).toHaveLength(1);
      expect(res.body.totals.requests).toBeGreaterThanOrEqual(1);
      expect(res.body.totals.succeeded).toBeGreaterThanOrEqual(1);
      expect(res.body.totals.users).toBeGreaterThanOrEqual(1);
      expect(res.body.totals.byStatus).toHaveProperty('blocked_quota');
      expect(res.body.models).toEqual(
        expect.arrayContaining([expect.objectContaining({ provider: 'fake', model: 'fake-1' })]),
      );
      expect(res.body.features).toEqual(
        expect.arrayContaining([expect.objectContaining({ feature: 'coach_chat' })]),
      );
      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain(CONTENT_SENTINEL);
      expect(raw).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
      expect(raw).not.toContain('@example.test');
      await admin('get', '/admin/ai/usage?days=8', as('owner')).expect(400);
    });

    it('one account by id: counts only, needs users.read too, audited; unknown id 404', async () => {
      const { who, send } = await coachUser('peruser');
      await send().expect(201);
      await send().expect(201);
      const res = await admin('get', `/admin/ai/users/${who.id}/usage?days=7`, as('owner')).expect(
        200,
      );
      expect(res.body).toMatchObject({
        userId: who.id,
        days: 7,
        totals: { requests: 2, succeeded: 2 },
      });
      expect(res.body.daily).toHaveLength(7);
      expect(JSON.stringify(res.body)).not.toContain(CONTENT_SENTINEL);
      const viewed = await db.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*)::bigint AS n FROM admin_audit_events
         WHERE action = 'admin.ai.user_usage_viewed' AND target_id = ${who.id}`;
      expect(Number(viewed[0]!.n)).toBe(1);

      const analyst = await admin(
        'get',
        `/admin/ai/users/${who.id}/usage`,
        as('read_only_analyst'),
      ).expect(403);
      expect(analyst.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
      await admin('get', `/admin/ai/users/${randomUUID()}/usage`, as('owner')).expect(404);
    });
  });

  describe('prompts', () => {
    it('lists versions without template text and activates an older version (audited, replay-safe)', async () => {
      const { AiPromptService } = await import('../src/modules/ai/index.js');
      const prompts = app.get(AiPromptService);
      const key = `admin-int.prompt-${Date.now()}`;
      const TEMPLATE = 'TEMPLATE-TEXT-sentinel {{name}}';
      await prompts.createVersion({ key, template: TEMPLATE, activate: true });
      await prompts.createVersion({ key, template: `${TEMPLATE} v2`, activate: true });

      const list = await admin('get', '/admin/ai/prompts', as('read_only_analyst')).expect(200);
      const entry = list.body.items.find((p: { key: string }) => p.key === key);
      expect(entry).toMatchObject({ key, activeVersion: 2 });
      expect(entry.versions.map((v: { version: number }) => v.version)).toEqual([1, 2]);
      expect(JSON.stringify(list.body)).not.toContain('TEMPLATE-TEXT-sentinel');

      const requestKey = randomUUID();
      const body = { version: 1, reason: 'Roll back the new wording', requestKey };
      const res = await admin('post', `/admin/ai/prompts/${key}/activate`, as('owner'))
        .send(body)
        .expect(200);
      expect(res.body).toMatchObject({ changed: true, prompt: { key, activeVersion: 1 } });
      expect((await prompts.resolveActive(key)).version).toBe(1);
      const again = await admin('post', `/admin/ai/prompts/${key}/activate`, as('owner'))
        .send(body)
        .expect(200);
      expect(again.body.changed).toBe(false);
      const records = await auditOf('admin.ai.prompt_activated', requestKey);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        before: { activeVersion: 2 },
        after: { activeVersion: 1 },
      });

      await admin('post', `/admin/ai/prompts/${key}/activate`, as('owner'))
        .send({ ...body, version: 9, requestKey: randomUUID() })
        .expect(404);
      await admin('post', `/admin/ai/prompts/${key}/activate`, as('read_only_analyst'))
        .send({ ...body, requestKey: randomUUID() })
        .expect(403);
    });
  });
});
