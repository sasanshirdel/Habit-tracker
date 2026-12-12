import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Capture, HabitDetail, Task } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P8-03, ADR-0069): server-side idempotency and the conflict matrix through
// the whole app on a real PostgreSQL + Redis. A replayed capture is answered from the stored
// response (one row), a reused id with another body is 422, concurrent attempts run the handler
// once, a stale task change is 409 with the current task, ids are per user, expired records are
// purged and records cascade with the user. Export: privacy.int.test.ts (`sync` section, empty).
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('sync: idempotency and conflicts (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `sync.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'en', timezone: 'Asia/Tehran' })
      .expect(202);
    const res = await http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD })
      .expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    return { id, cookie, csrf: res.body.csrfToken as string };
  }
  type Signed = Awaited<ReturnType<typeof signedUp>>;

  const as = (who: Signed, method: Method, path: string, operationId?: string) => {
    const req = http()[method](`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);
    if (method !== 'get') req.set('X-CSRF-Token', who.csrf);
    if (operationId) req.set('X-Operation-Id', operationId);
    return req;
  };
  const captureCount = (who: Signed) => db.capture.count({ where: { userId: who.id } });
  const keys = (who: Signed) => db.idempotencyKey.findMany({ where: { userId: who.id } });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}sync`;
    process.env.TRUST_PROXY = '1';
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const logger = new JsonLogger({
      service: 'api',
      level: 'error',
      format: 'json',
      includeErrorMessages: false,
      write: () => undefined,
    });
    app = await createApp(AppModule, { logger });
    await app.init();
    await awaitAppReady(app);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
  });

  it('replays a capture whose response was lost: same response, one capture', async () => {
    const me = await signedUp('replay');
    const op = randomUUID();
    const first = await as(me, 'post', '/captures', op).send({ text: 'buy milk' }).expect(201);
    expect(first.headers['idempotent-replayed']).toBeUndefined();
    const again = await as(me, 'post', '/captures', op).send({ text: 'buy milk' }).expect(201);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect(again.body).toEqual(first.body);
    expect(await captureCount(me)).toBe(1);
    // `Idempotency-Key` is the same id.
    await as(me, 'post', '/captures')
      .set('Idempotency-Key', op)
      .send({ text: 'buy milk' })
      .expect(201)
      .expect('Idempotent-Replayed', 'true');
    expect(await captureCount(me)).toBe(1);
    const [record] = await keys(me);
    expect(record).toMatchObject({
      key: op,
      method: 'POST',
      route: 'POST /api/v1/captures',
      status: 'completed',
      responseStatus: 201,
    });
    expect(record!.expiresAt.getTime() - record!.createdAt.getTime()).toBe(7 * 24 * 3600 * 1000);
    // Without an id nothing is stored and every request creates.
    await as(me, 'post', '/captures').send({ text: 'buy milk' }).expect(201);
    expect(await captureCount(me)).toBe(2);
    expect(await keys(me)).toHaveLength(1);
  });

  it('refuses an id reused for a different request with 422 IDEMPOTENCY_KEY_REUSED', async () => {
    const me = await signedUp('reuse');
    const op = randomUUID();
    await as(me, 'post', '/captures', op).send({ text: 'one' }).expect(201);
    const res = await as(me, 'post', '/captures', op).send({ text: 'two' }).expect(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await captureCount(me)).toBe(1);
    // Malformed ids and ids on routes the queue never replays are refused outright.
    const bad = await as(me, 'post', '/captures', 'not ok').send({ text: 'x' }).expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    const notSyncable = await as(me, 'patch', '/account/profile', randomUUID())
      .send({ displayName: 'X' })
      .expect(400);
    expect(notSyncable.body.error).toMatchObject({
      code: 'BAD_REQUEST',
      details: { reason: 'operation_not_syncable' },
    });
    expect(await captureCount(me)).toBe(1);
  });

  it('runs concurrent attempts with one id once; the others replay or are told to retry', async () => {
    const me = await signedUp('concurrent');
    const op = randomUUID();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => as(me, 'post', '/captures', op).send({ text: 'race' })),
    );
    expect(await captureCount(me)).toBe(1);
    for (const res of results) {
      if (res.status === 201) continue;
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'CONFLICT',
        details: { reason: 'operation_in_progress' },
      });
    }
    expect(results.filter((r) => r.status === 201).length).toBeGreaterThanOrEqual(1);
    const ids = new Set(results.filter((r) => r.status === 201).map((r) => (r.body as Capture).id));
    expect(ids.size).toBe(1);
  });

  it('refuses a stale task change with 409 VERSION_CONFLICT and the current task', async () => {
    const me = await signedUp('conflict');
    const task = (await as(me, 'post', '/tasks').send({ title: 'Write report' }).expect(201))
      .body as Task;
    // Changed elsewhere: version 1 → 2.
    await as(me, 'patch', `/tasks/${task.id}`)
      .send({ status: 'in_progress', expectedVersion: 1 })
      .expect(200);
    // The queued change made against version 1 arrives later.
    const op = randomUUID();
    const res = await as(me, 'patch', `/tasks/${task.id}`, op).send({
      status: 'completed',
      expectedVersion: 1,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error.code).toBe('VERSION_CONFLICT');
    expect(res.body.error.details).toMatchObject({
      currentVersion: 2,
      current: { id: task.id, version: 2, status: 'in_progress', title: 'Write report' },
    });
    // Errors are not stored: a retry of the same id runs again (and conflicts again).
    expect(await keys(me)).toHaveLength(0);
    await as(me, 'patch', `/tasks/${task.id}`, op)
      .send({ status: 'completed', expectedVersion: 1 })
      .expect(409);
    const applied = await as(me, 'patch', `/tasks/${task.id}`, randomUUID())
      .send({ status: 'completed', expectedVersion: 2 })
      .expect(200);
    expect(applied.body).toMatchObject({ status: 'completed', version: 3 });
    // A replay of a succeeded status change answers the stored task, not a conflict.
    const op2 = randomUUID();
    const first = await as(me, 'patch', `/tasks/${task.id}`, op2)
      .send({ status: 'todo', expectedVersion: 3 })
      .expect(200);
    const replay = await as(me, 'patch', `/tasks/${task.id}`, op2)
      .send({ status: 'todo', expectedVersion: 3 })
      .expect(200)
      .expect('Idempotent-Replayed', 'true');
    expect(replay.body).toEqual(first.body);
    // Without expectedVersion the last write wins (habit check-ins, legacy queued writes).
    await as(me, 'patch', `/tasks/${task.id}`).send({ status: 'completed' }).expect(200);
  });

  it('honours the header on habit check-ins (last write per day wins)', async () => {
    const me = await signedUp('checkin');
    const created = await as(me, 'post', '/habits')
      .send({ name: 'Read', type: 'binary', schedule: { kind: 'daily' } })
      .expect(201);
    const habitId = (created.body as HabitDetail).habit.id;
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tehran' }).format(new Date());
    const op = randomUUID();
    const body = { operationId: op, localDate: today, action: 'set', value: 1 };
    const first = await as(me, 'post', `/habits/${habitId}/check-ins`, op).send(body).expect(200);
    const again = await as(me, 'post', `/habits/${habitId}/check-ins`, op)
      .send(body)
      .expect(200)
      .expect('Idempotent-Replayed', 'true');
    expect(again.body).toEqual(first.body);
  });

  it('keeps ids per user: user B never sees or collides with user A’s record', async () => {
    const alice = await signedUp('alice');
    const bob = await signedUp('bob');
    const op = randomUUID();
    const a = await as(alice, 'post', '/captures', op).send({ text: 'alice' }).expect(201);
    const b = await as(bob, 'post', '/captures', op).send({ text: 'bob' }).expect(201);
    expect(b.headers['idempotent-replayed']).toBeUndefined();
    expect((b.body as Capture).id).not.toBe((a.body as Capture).id);
    expect((b.body as Capture).text).toBe('bob');
    expect(await captureCount(alice)).toBe(1);
    expect(await captureCount(bob)).toBe(1);
  });

  it('forgets expired ids (purge job) and cascades with the user', async () => {
    const me = await signedUp('expiry');
    const op = randomUUID();
    await as(me, 'post', '/captures', op).send({ text: 'old' }).expect(201);
    await db.idempotencyKey.updateMany({
      where: { userId: me.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    // An expired record is taken over: the same id creates again.
    await as(me, 'post', '/captures', op).send({ text: 'old' }).expect(201);
    expect(await captureCount(me)).toBe(2);
    await db.idempotencyKey.updateMany({
      where: { userId: me.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const other = await signedUp('expiry-other');
    await as(other, 'post', '/captures', randomUUID()).send({ text: 'kept' }).expect(201);

    const { IdempotencyPurgeService } = await import('../src/modules/sync/index.js');
    const { PrismaService } = await import('../src/database/index.js');
    const purger = new IdempotencyPurgeService(app.get(PrismaService));
    expect(await purger.purge(new Date(), 1)).toBeGreaterThanOrEqual(1);
    expect(await keys(me)).toHaveLength(0);
    expect(await keys(other)).toHaveLength(1);

    // Hard delete of the user (the account purge) removes their records.
    await db.user.delete({ where: { id: other.id } });
    expect(await db.idempotencyKey.count({ where: { userId: other.id } })).toBe(0);
  });
});
