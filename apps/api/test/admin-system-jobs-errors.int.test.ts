import 'reflect-metadata';
import { createHash } from 'node:crypto';
import {
  Controller,
  Get,
  HttpStatus,
  Module,
  NotFoundException,
  Param,
  type INestApplication,
} from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { Public } from '../src/common/auth/index.js';
import { ApiException } from '../src/common/errors/api-exception.js';
import { PrismaClient, type AdminRole } from '../src/generated/prisma/client.js';
import { base32Decode, hotp, totpStep } from '../src/modules/admin/totp.js';
import type { QueueProducer as QueueProducerType } from '../src/queue/index.js';
import type { SystemErrorEventsService as ErrorEventsType } from '../src/modules/system/index.js';
import { awaitAppReady } from './integration/app-readiness.js';
import { waitForJobState } from './integration/queue-helpers.js';

// Integration (backlog P10-12 part 2, ADR-0093): the admin jobs view and error view through the
// whole app on a real PostgreSQL and Redis — per-queue counts; a failed job listed with a redacted
// reason and payload key names only; retry needs `system.jobs.write` + a fresh step-up, is
// audited with before / after and is idempotent; unexpected 5xx stored as identifiers only (route
// template, never the URL or query) and shown grouped; known 503s and 4xx not stored; retention;
// permission refusals per role; a customer session never reaches these routes (401).
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'admin correct horse battery staple';
const CUSTOMER_PASSWORD = 'correct horse battery staple';
const WEB_ORIGIN = 'http://localhost:3000';
const ADMIN_ORIGIN = 'http://admin.localhost:3100';
const ENCRYPTION_KEY = Buffer.alloc(32, 0x5a).toString('base64');
const QUEUE_PREFIX = `${keyPrefix}sysjobs`;
const PERSONAL_EMAIL = 'sara.private@example.com';
const PERSONAL_ID = 'zz-user-777';

let seq = 0;
let ipSeq = 0;
const freshIp = () => {
  const n = ++ipSeq;
  return `100.67.${Math.floor(n / 250)}.${(n % 250) + 1}`;
};
const sha256 = (token: string) => new Uint8Array(createHash('sha256').update(token).digest());

function cookieFrom(setCookie: string[] | string | undefined, name: string): string | undefined {
  for (const header of Array.isArray(setCookie) ? setCookie : [setCookie ?? '']) {
    const match = new RegExp(`^${name}=([A-Za-z0-9_-]*);`).exec(header);
    if (match) return match[1];
  }
  return undefined;
}

/** Test-only routes that fail on purpose (public; nothing here ships). */
@Public()
@Controller('error-view-test')
class ErrorViewTestController {
  @Get('boom/:id')
  boom(@Param('id') id: string): never {
    throw new TypeError(`cannot read ${PERSONAL_EMAIL} of ${id}`);
  }

  @Get('driver')
  driver(): never {
    throw Object.assign(new Error(`write failed for ${PERSONAL_EMAIL}`), { code: 'P2034' });
  }

  @Get('known')
  known(): never {
    throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, 'SERVICE_UNAVAILABLE', 'Down.');
  }

  @Get('missing')
  missing(): never {
    throw new NotFoundException();
  }
}

interface AdminSession {
  token: string;
  csrf: string;
}

interface Admin {
  id: string;
  session: AdminSession;
}

describe('admin jobs and error views (real PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let producer: QueueProducerType;
  let errorEvents: ErrorEventsType;
  let hashPassword: (password: string) => Promise<string>;
  let owner: Admin;
  let superAdmin: Admin;
  let support: Admin;
  let analyst: Admin;
  let billing: Admin;
  let customerCookie: string;
  let customerCsrf: string;
  const http = () => request(app.getHttpServer());

  function admin(method: 'get' | 'post', path: string, s: AdminSession) {
    const agent = http();
    let req = agent[method](`/api/v1${path}`)
      .set('X-Forwarded-For', freshIp())
      .set('Cookie', `__Host-admin_session=${s.token}`);
    if (method !== 'get') req = req.set('X-CSRF-Token', s.csrf);
    return req;
  }

  function rotated(res: request.Response): AdminSession {
    const token = cookieFrom(res.headers['set-cookie'], '__Host-admin_session');
    if (!token) throw new Error('no rotated cookie');
    return { token, csrf: res.body.csrfToken as string };
  }

  async function createAdmin(role: AdminRole, label: string): Promise<Admin> {
    const email = `jobs.${label}.${Date.now()}.${++seq}@example.test`;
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

  async function staleStepUp(s: AdminSession): Promise<void> {
    await db.$executeRaw`
      UPDATE admin_sessions
         SET created_at = created_at - make_interval(mins => 30),
             mfa_verified_at = mfa_verified_at - make_interval(mins => 30),
             reauthenticated_at = reauthenticated_at - make_interval(mins => 30)
       WHERE token_hash = ${sha256(s.token)}`;
  }

  /** Adds a job that fails once (attempts: 1) and waits until it is in the failed set. */
  async function failedJob(jobId: string): Promise<void> {
    const queue = producer.queue('system');
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null });
    const worker = new Worker(
      'system',
      async (job) => {
        if (job.name === 'test.always-fails') {
          throw new Error(
            `delivery to ${PERSONAL_EMAIL} failed token=abcdef0123456789abcdef0123456789\n    at x (/app/y.js:1:1)`,
          );
        }
      },
      { connection, prefix: QUEUE_PREFIX, autorun: true },
    );
    try {
      await queue.add(
        'test.always-fails',
        { userId: PERSONAL_ID, email: PERSONAL_EMAIL },
        { jobId, attempts: 1 },
      );
      await waitForJobState(queue, jobId, 'failed');
    } finally {
      await worker.close();
      connection.disconnect();
    }
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    // A queue namespace of this file only, so counts and the failed set are not shared.
    process.env.QUEUE_PREFIX = QUEUE_PREFIX;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}sysjobsrl`;
    process.env.TRUST_PROXY = '1';
    process.env.CORS_ORIGINS = WEB_ORIGIN;
    process.env.ADMIN_CORS_ORIGINS = ADMIN_ORIGIN;
    process.env.ADMIN_MFA_ENCRYPTION_KEY = ENCRYPTION_KEY;
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');

    @Module({ imports: [AppModule], controllers: [ErrorViewTestController] })
    class ErrorViewTestModule {}

    app = await createApp(ErrorViewTestModule, {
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
    const { QueueProducer } = await import('../src/queue/index.js');
    producer = app.get(QueueProducer);
    const { SystemErrorEventsService } = await import('../src/modules/system/index.js');
    errorEvents = app.get(SystemErrorEventsService);
    const { PasswordHasher } = await import('../src/modules/identity/index.js');
    const hasher = app.get(PasswordHasher);
    hashPassword = (password) => hasher.hash(password);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });

    owner = await createAdmin('owner', 'owner');
    superAdmin = await createAdmin('super_admin', 'super');
    support = await createAdmin('support_admin', 'support');
    analyst = await createAdmin('read_only_analyst', 'analyst');
    billing = await createAdmin('billing_admin', 'billing');

    const email = `jobs.customer.${Date.now()}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password: CUSTOMER_PASSWORD, locale: 'en', timezone: 'Asia/Tehran' })
      .expect(202);
    const login = await http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', WEB_ORIGIN)
      .send({ email, password: CUSTOMER_PASSWORD })
      .expect(200);
    customerCookie = (login.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    customerCsrf = login.body.csrfToken as string;
  }, 180_000);

  afterAll(async () => {
    if (producer) {
      for (const name of ['system', 'email'] as const)
        await producer.queue(name).obliterate({ force: true });
    }
    await db?.systemErrorEvent.deleteMany();
    await app?.close();
    await db?.$disconnect();
    for (const key of [
      'QUEUE_PREFIX',
      'TRUST_PROXY',
      'CORS_ORIGINS',
      'ADMIN_CORS_ORIGINS',
      'ADMIN_MFA_ENCRYPTION_KEY',
    ])
      delete process.env[key];
    process.env.QUEUE_PREFIX = `${keyPrefix}q`;
  });

  describe('jobs view', () => {
    it('lists every queue with its counts and the retention', async () => {
      const res = await admin('get', '/admin/system/jobs', owner.session).expect(200);
      expect(res.body.items.map((q: { name: string }) => q.name)).toEqual(['system', 'email']);
      for (const q of res.body.items) {
        expect(q.paused).toBe(false);
        expect(Object.keys(q.counts).sort()).toEqual(
          ['active', 'completed', 'delayed', 'failed', 'waiting'].sort(),
        );
      }
      expect(res.body.retention).toEqual({ failedDays: 7, completedHours: 24 });
    });

    it('shows a failed job with a redacted reason and payload key names only', async () => {
      await failedJob('it-fail-1');
      const counts = await admin('get', '/admin/system/jobs', superAdmin.session).expect(200);
      expect(
        counts.body.items.find((q: { name: string }) => q.name === 'system').counts.failed,
      ).toBe(1);

      const res = await admin(
        'get',
        '/admin/system/jobs/system/failed?limit=10',
        owner.session,
      ).expect(200);
      expect(res.body.queue).toBe('system');
      const item = res.body.items.find((j: { id: string }) => j.id === 'it-fail-1');
      expect(item).toMatchObject({
        name: 'test.always-fails',
        attemptsMade: 1,
        maxAttempts: 1,
        payloadKeys: ['email', 'userId'],
      });
      expect(item.reason).toBe('delivery to [email] failed token=[redacted]');
      expect(item.failedAt).toEqual(expect.any(String));
      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain(PERSONAL_EMAIL);
      expect(raw).not.toContain(PERSONAL_ID);
      expect(raw).not.toContain('abcdef0123456789');
      expect(raw).not.toContain('/app/y.js');
    });

    it('refuses unknown queues, bad ids and bad limits (400)', async () => {
      await admin('get', '/admin/system/jobs/nope/failed', owner.session).expect(400);
      await admin('get', '/admin/system/jobs/system/failed?limit=500', owner.session).expect(400);
      await admin('post', '/admin/system/jobs/system/failed/bad!id/retry', owner.session).expect(
        400,
      );
    });

    it('read routes: only roles holding system.read (403 for the others)', async () => {
      for (const who of [support, analyst, billing]) {
        for (const path of ['/admin/system/jobs', '/admin/system/jobs/system/failed']) {
          const res = await admin('get', path, who.session).expect(403);
          expect(res.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
        }
      }
    });

    it('retry: permission and fresh step-up required; nothing moves when refused', async () => {
      const denied = await admin(
        'post',
        '/admin/system/jobs/system/failed/it-fail-1/retry',
        support.session,
      ).expect(403);
      expect(denied.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
      const stale = await createAdmin('super_admin', 'stale');
      await staleStepUp(stale.session);
      const res = await admin(
        'post',
        '/admin/system/jobs/system/failed/it-fail-1/retry',
        stale.session,
      ).expect(403);
      expect(res.body.error.code).toBe('ADMIN_STEP_UP_REQUIRED');
      expect(await (await producer.queue('system').getJob('it-fail-1'))!.getState()).toBe('failed');
    });

    it('retry moves the job back to waiting, audited; a second retry is a no-op', async () => {
      const first = await admin(
        'post',
        '/admin/system/jobs/system/failed/it-fail-1/retry',
        owner.session,
      ).expect(200);
      expect(first.body).toEqual({
        queue: 'system',
        id: 'it-fail-1',
        retried: true,
        state: 'waiting',
      });
      expect(await (await producer.queue('system').getJob('it-fail-1'))!.getState()).toBe(
        'waiting',
      );

      const second = await admin(
        'post',
        '/admin/system/jobs/system/failed/it-fail-1/retry',
        owner.session,
      ).expect(200);
      expect(second.body).toEqual({
        queue: 'system',
        id: 'it-fail-1',
        retried: false,
        state: 'waiting',
      });

      const audit = await db.adminAuditEvent.findMany({
        where: { action: 'admin.system.job_retried', targetId: 'it-fail-1' },
        orderBy: { seq: 'asc' },
      });
      expect(
        audit.map((a) => [a.outcome, a.targetType, a.actorAdminId, a.before, a.after]),
      ).toEqual([
        [
          'success',
          'queue_job',
          owner.id,
          { state: 'failed', attemptsMade: 1 },
          { state: 'waiting' },
        ],
        [
          'success',
          'queue_job',
          owner.id,
          { state: 'waiting', attemptsMade: 1 },
          { state: 'waiting' },
        ],
      ]);
      expect(audit[0]!.details).toMatchObject({
        queue: 'system',
        jobName: 'test.always-fails',
        changed: true,
      });
      expect(audit[1]!.details).toMatchObject({ changed: false });
      expect(JSON.stringify(audit.map((a) => [a.details, a.before, a.after]))).not.toContain(
        PERSONAL_EMAIL,
      );
    });

    it('retry of an unknown job → 404, audited as refused', async () => {
      const res = await admin(
        'post',
        '/admin/system/jobs/email/failed/it-missing/retry',
        superAdmin.session,
      ).expect(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
      const audit = await db.adminAuditEvent.findFirst({
        where: { action: 'admin.system.job_retried', targetId: 'it-missing' },
      });
      expect(audit).toMatchObject({ outcome: 'refused', actorAdminId: superAdmin.id });
    });
  });

  describe('error view', () => {
    it('stores unexpected 5xx as identifiers only — route template, never the URL or query', async () => {
      // Earlier files of the run may have recorded their own unexpected errors: start empty.
      await errorEvents.settled();
      await db.systemErrorEvent.deleteMany();
      const res = await http()
        .get(`/api/v1/error-view-test/boom/abc123?email=${encodeURIComponent(PERSONAL_EMAIL)}`)
        .set('X-Forwarded-For', freshIp())
        .expect(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      await http()
        .get('/api/v1/error-view-test/boom/def456')
        .set('X-Forwarded-For', freshIp())
        .expect(500);
      await http()
        .get('/api/v1/error-view-test/driver')
        .set('X-Forwarded-For', freshIp())
        .expect(500);
      // Known states and client errors are not stored.
      await http()
        .get('/api/v1/error-view-test/known')
        .set('X-Forwarded-For', freshIp())
        .expect(503);
      await http()
        .get('/api/v1/error-view-test/missing')
        .set('X-Forwarded-For', freshIp())
        .expect(404);
      await errorEvents.settled();

      const rows = await db.systemErrorEvent.findMany({ orderBy: { occurredAt: 'asc' } });
      expect(
        rows.map((r) => [r.method, r.route, r.status, r.code, r.errorClass, r.errorCode]),
      ).toEqual([
        ['GET', '/api/v1/error-view-test/boom/:id', 500, 'INTERNAL_ERROR', 'TypeError', null],
        ['GET', '/api/v1/error-view-test/boom/:id', 500, 'INTERNAL_ERROR', 'TypeError', null],
        ['GET', '/api/v1/error-view-test/driver', 500, 'INTERNAL_ERROR', 'Error', 'P2034'],
      ]);
      expect(rows[0]!.requestId).toBe(res.headers['x-request-id']);
      const raw = JSON.stringify(rows);
      for (const leaked of [PERSONAL_EMAIL, 'abc123', 'email=', 'cannot read']) {
        expect(raw).not.toContain(leaked);
      }
    });

    it('shows grouped counts and the latest errors', async () => {
      const res = await admin('get', '/admin/system/errors?hours=24', owner.session).expect(200);
      expect(res.body).toMatchObject({ hours: 24, retentionDays: 30, total: 3 });
      expect(res.body.groups[0]).toMatchObject({
        method: 'GET',
        route: '/api/v1/error-view-test/boom/:id',
        code: 'INTERNAL_ERROR',
        errorClass: 'TypeError',
        count: 2,
      });
      expect(res.body.groups).toHaveLength(2);
      expect(res.body.recent).toHaveLength(3);
      expect(res.body.recent[0].route).toBe('/api/v1/error-view-test/driver');
      expect(JSON.stringify(res.body)).not.toContain(PERSONAL_EMAIL);
    });

    it('never shows events past the 30-day retention', async () => {
      await db.systemErrorEvent.create({
        data: {
          occurredAt: new Date(Date.now() - 31 * 24 * 60 * 60 * 1000),
          requestId: 'old-request-0001',
          method: 'GET',
          route: '/api/v1/old',
          status: 500,
          code: 'INTERNAL_ERROR',
        },
      });
      const res = await admin(
        'get',
        '/admin/system/errors?hours=720&limit=100',
        owner.session,
      ).expect(200);
      expect(res.body.total).toBe(3);
      expect(JSON.stringify(res.body)).not.toContain('old-request-0001');
    });

    it('refuses an unknown window (400) and roles without system.read (403)', async () => {
      await admin('get', '/admin/system/errors?hours=5', owner.session).expect(400);
      for (const who of [support, analyst, billing]) {
        const res = await admin('get', '/admin/system/errors', who.session).expect(403);
        expect(res.body.error.code).toBe('ADMIN_PERMISSION_DENIED');
      }
    });
  });

  it('a customer session never reaches the jobs or error views (401)', async () => {
    for (const [method, path] of [
      ['get', '/admin/system/jobs'],
      ['get', '/admin/system/jobs/system/failed'],
      ['post', '/admin/system/jobs/system/failed/it-fail-1/retry'],
      ['get', '/admin/system/errors'],
    ] as const) {
      const agent = http();
      const res = await agent[method](`/api/v1${path}`)
        .set('X-Forwarded-For', freshIp())
        .set('Cookie', customerCookie)
        .set('X-CSRF-Token', customerCsrf);
      expect({ path, status: res.status, code: res.body?.error?.code }).toEqual({
        path,
        status: 401,
        code: 'UNAUTHENTICATED',
      });
    }
  });
});
