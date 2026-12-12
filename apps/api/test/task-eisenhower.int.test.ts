import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { Task } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { UserDataExportRegistry, UserDataExportService } from '../src/data-export/index.js';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { TasksDataExportContributor } from '../src/modules/tasks/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P4-08, ADR-0046): the Eisenhower flags of tasks through the whole app on a
// real PostgreSQL + Redis — create / move (PATCH + expectedVersion) / clear, the both-or-neither
// rule in the API and in the database, the `quadrant` list filter, priority left alone, the next
// occurrence of a recurring task keeping its classification, owner scoping and the export.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('tasks: Eisenhower matrix (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `eisenhower.${label}.${Date.now()}.${++seq}@example.test`;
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

  const as = (who: Signed, method: Method, path: string) => {
    const req = http()[method](`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);
    if (method !== 'get') req.set('X-CSRF-Token', who.csrf);
    return req;
  };
  const createTask = async (who: Signed, body: Record<string, unknown> = {}) =>
    (
      await as(who, 'post', '/tasks')
        .send({ title: 'Task', ...body })
        .expect(201)
    ).body as Task;
  const titles = async (who: Signed, query = '') =>
    ((await as(who, 'get', `/tasks${query}`).expect(200)).body.data as Task[])
      .map((t) => t.title)
      .sort();

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}eisenhower`;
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

  it('creates unclassified by default or in a quadrant; both flags or neither', async () => {
    const who = await signedUp('create');
    const plain = await createTask(who);
    expect(plain).toMatchObject({ urgent: null, important: null, quadrant: null });
    const doFirst = await createTask(who, { urgent: true, important: true });
    expect(doFirst.quadrant).toBe('do_first');
    expect((await createTask(who, { urgent: false, important: true })).quadrant).toBe('schedule');
    expect((await createTask(who, { urgent: true, important: false })).quadrant).toBe('delegate');
    expect((await createTask(who, { urgent: false, important: false })).quadrant).toBe('eliminate');
    for (const body of [
      { urgent: true },
      { important: false },
      { urgent: true, important: null },
    ]) {
      const res = await as(who, 'post', '/tasks')
        .send({ title: 'x', ...body })
        .expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
    await as(who, 'post', '/tasks')
      .send({ title: 'x', urgent: 'yes', important: true })
      .expect(400);
    // The read carries the flags too.
    const read = await as(who, 'get', `/tasks/${doFirst.id}`).expect(200);
    expect(read.body).toMatchObject({ urgent: true, important: true, quadrant: 'do_first' });
  });

  it('moves between quadrants with PATCH + expectedVersion; clears back to unclassified', async () => {
    const who = await signedUp('move');
    const task = await createTask(who, { priority: 'critical' });
    // Classifying an unclassified task needs both flags (the task after the edit is checked).
    const partial = await as(who, 'patch', `/tasks/${task.id}`).send({ urgent: true }).expect(400);
    expect(partial.body.error.code).toBe('VALIDATION_FAILED');
    const moved = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ urgent: false, important: true, expectedVersion: task.version })
      .expect(200);
    expect(moved.body).toMatchObject({ quadrant: 'schedule', version: task.version + 1 });
    // A stale version is refused and nothing changes.
    const stale = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ urgent: true, important: true, expectedVersion: task.version })
      .expect(409);
    expect(stale.body.error.code).toBe('VERSION_CONFLICT');
    // On a classified task one flag alone moves it.
    const urgentToo = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ urgent: true, expectedVersion: moved.body.version })
      .expect(200);
    expect(urgentToo.body.quadrant).toBe('do_first');
    // Moving to the same quadrant is a no-op: no version bump, never a conflict.
    const same = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ urgent: true, important: true, expectedVersion: 1 })
      .expect(200);
    expect(same.body.version).toBe(urgentToo.body.version);
    // Clearing one flag alone would leave half a classification.
    await as(who, 'patch', `/tasks/${task.id}`).send({ important: null }).expect(400);
    const cleared = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ urgent: null, important: null })
      .expect(200);
    expect(cleared.body).toMatchObject({ urgent: null, important: null, quadrant: null });
    // Priority is independent of the matrix: moves never touch it.
    expect(cleared.body.priority).toBe('critical');
    // Archived tasks are read-only, the matrix included.
    await as(who, 'post', `/tasks/${task.id}/archive`).expect(200);
    const archived = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ urgent: true, important: true })
      .expect(409);
    expect(archived.body.error.code).toBe('TASK_ARCHIVED');
  });

  it('filters the list by quadrant or unclassified', async () => {
    const who = await signedUp('filter');
    await createTask(who, { title: 'Do', urgent: true, important: true });
    await createTask(who, { title: 'Plan', urgent: false, important: true });
    await createTask(who, { title: 'Hand off', urgent: true, important: false });
    await createTask(who, { title: 'Drop', urgent: false, important: false });
    await createTask(who, { title: 'Later' });
    expect(await titles(who, '?quadrant=do_first')).toEqual(['Do']);
    expect(await titles(who, '?quadrant=schedule')).toEqual(['Plan']);
    expect(await titles(who, '?quadrant=delegate')).toEqual(['Hand off']);
    expect(await titles(who, '?quadrant=eliminate')).toEqual(['Drop']);
    expect(await titles(who, '?quadrant=unclassified')).toEqual(['Later']);
    expect(await titles(who, '?quadrant=unclassified&status=completed')).toEqual([]);
    const bad = await as(who, 'get', '/tasks?quadrant=urgent').expect(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
  });

  it('the next occurrence of a recurring task keeps its classification', async () => {
    const who = await signedUp('recurrence');
    const task = await createTask(who, {
      title: 'Weekly review',
      dueDate: '2030-01-07',
      recurrence: { frequency: 'daily' },
      urgent: false,
      important: true,
    });
    await as(who, 'patch', `/tasks/${task.id}`).send({ status: 'completed' }).expect(200);
    const open = ((await as(who, 'get', '/tasks?status=todo').expect(200)).body.data as Task[])[0]!;
    expect(open.id).not.toBe(task.id);
    expect(open).toMatchObject({ urgent: false, important: true, quadrant: 'schedule' });
  });

  it('another user cannot classify, move or list your tasks (404, nothing changes)', async () => {
    const alice = await signedUp('alice');
    const mallory = await signedUp('mallory');
    const task = await createTask(alice, { title: 'Private', urgent: true, important: true });
    const res = await as(mallory, 'patch', `/tasks/${task.id}`)
      .send({ urgent: false, important: false })
      .expect(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(await titles(mallory, '?quadrant=do_first')).toEqual([]);
    const stored = await as(alice, 'get', `/tasks/${task.id}`).expect(200);
    expect(stored.body).toMatchObject({ quadrant: 'do_first', version: 1 });
  });

  it('the database refuses half a classification; the export carries the flags', async () => {
    const who = await signedUp('db');
    await expect(
      db.task.create({ data: { userId: who.id, title: 'T', urgent: true } }),
    ).rejects.toThrow();
    await expect(
      db.task.create({ data: { userId: who.id, title: 'T', important: false } }),
    ).rejects.toThrow();
    const task = await createTask(who, { title: 'Exported', urgent: true, important: false });
    const registry = new UserDataExportRegistry();
    new TasksDataExportContributor(registry).onModuleInit();
    const file = await new UserDataExportService(
      db as unknown as PrismaService,
      registry,
    ).exportFor(who.id);
    const section = file.sections.tasks as { tasks: Partial<Task>[] };
    expect(section.tasks.find((t) => t.id === task.id)).toMatchObject({
      urgent: true,
      important: false,
      quadrant: 'delegate',
    });
  });
});
