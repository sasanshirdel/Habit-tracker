import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { PlannerBlock, PlannerView, Task } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P4-07, ADR-0045): the planner through the whole app on a real PostgreSQL +
// Redis — blocks, moves with expectedVersion, conflicts flagged (never refused), availability,
// task links (archived, deleted, purged → SET NULL), owner scoping (404), CHECKs and the cap.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const MON = '2030-01-07';
const TUE = '2030-01-08';

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('planner (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, timezone = 'Asia/Tehran') {
    const email = `planner.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'en', timezone })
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
        .send({ title: 'Write report', ...body })
        .expect(201)
    ).body as Task;
  const createBlock = async (who: Signed, body: Record<string, unknown>, status = 201) =>
    (await as(who, 'post', '/planner/blocks').send(body).expect(status)).body as PlannerBlock;
  const view = async (who: Signed, from = MON, to = TUE) =>
    (await as(who, 'get', `/planner?from=${from}&to=${to}`).expect(200)).body as PlannerView;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}planner`;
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

  it('plans a task block (title from the task) and answers the view with default hours', async () => {
    const who = await signedUp('plan');
    const task = await createTask(who, { dueDate: TUE, estimatedMinutes: 45 });
    const block = await createBlock(who, {
      date: MON,
      startMinute: 600,
      endMinute: 645,
      taskId: task.id,
      bufferAfterMinutes: 15,
    });
    expect(block).toMatchObject({
      date: MON,
      kind: 'task',
      title: 'Write report',
      taskId: task.id,
      task: { id: task.id, status: 'todo', dueDate: TUE, estimatedMinutes: 45, state: 'active' },
      bufferBeforeMinutes: 0,
      bufferAfterMinutes: 15,
      version: 1,
    });
    const v = await view(who);
    expect(v).toMatchObject({ from: MON, to: TUE, timeZone: 'Asia/Tehran' });
    expect(v.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(v.availability.isDefault).toBe(true);
    expect(v.days).toEqual([
      {
        date: MON,
        weekday: 1,
        startMinute: 540,
        endMinute: 1020,
        availableMinutes: 480,
        plannedMinutes: 60,
        freeMinutes: 420,
        overCapacity: false,
      },
      expect.objectContaining({ date: TUE, weekday: 2, plannedMinutes: 0 }),
    ]);
    expect(v.blocks.map((b) => b.id)).toEqual([block.id]);
    expect(v.conflicts).toEqual([]);
  });

  it('flags overlaps, buffers, hours, capacity and past-due — and still saves every block', async () => {
    const who = await signedUp('conflicts');
    const task = await createTask(who, { dueDate: MON });
    const a = await createBlock(who, {
      date: MON,
      startMinute: 600,
      endMinute: 660,
      kind: 'focus',
      title: 'Deep work',
      bufferAfterMinutes: 10,
    });
    const b = await createBlock(who, {
      date: MON,
      startMinute: 630,
      endMinute: 700,
      kind: 'event',
      title: 'Call',
    });
    const c = await createBlock(who, {
      date: MON,
      startMinute: 705,
      endMinute: 720,
      kind: 'break',
      title: 'Tea',
      bufferBeforeMinutes: 10,
    });
    const late = await createBlock(who, {
      date: TUE,
      startMinute: 1020,
      endMinute: 1080,
      taskId: task.id,
    });
    const v = await view(who);
    expect(v.conflicts).toEqual([
      { type: 'overlap', date: MON, blockIds: [a.id, b.id].sort() },
      { type: 'buffer_overlap', date: MON, blockIds: [b.id, c.id].sort() },
      { type: 'outside_availability', date: TUE, blockIds: [late.id] },
      { type: 'past_due', date: TUE, blockIds: [late.id] },
    ]);
    // A whole day of blocks: over capacity, still saved.
    await createBlock(who, {
      date: TUE,
      startMinute: 540,
      endMinute: 1020,
      kind: 'focus',
      title: 'All day',
    });
    const full = await view(who, TUE, TUE);
    expect(full.days[0]).toMatchObject({ plannedMinutes: 540, freeMinutes: 0, overCapacity: true });
    expect(full.conflicts).toContainEqual({ type: 'over_capacity', date: TUE, blockIds: [] });
  });

  it('moves and resizes with expectedVersion; a stale write answers 409', async () => {
    const who = await signedUp('move');
    const block = await createBlock(who, {
      date: MON,
      startMinute: 600,
      endMinute: 660,
      kind: 'focus',
      title: 'Deep work',
    });
    const moved = (
      await as(who, 'patch', `/planner/blocks/${block.id}`)
        .send({ date: TUE, startMinute: 720, endMinute: 810, expectedVersion: 1 })
        .expect(200)
    ).body as PlannerBlock;
    expect(moved).toMatchObject({ date: TUE, startMinute: 720, endMinute: 810, version: 2 });
    const stale = await as(who, 'patch', `/planner/blocks/${block.id}`)
      .send({ startMinute: 600, expectedVersion: 1 })
      .expect(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: 2 },
    });
    // A no-op with a stale version is fine.
    await as(who, 'patch', `/planner/blocks/${block.id}`)
      .send({ startMinute: 720, expectedVersion: 1 })
      .expect(200);
    // The merged block must still end after it starts.
    const broken = await as(who, 'patch', `/planner/blocks/${block.id}`)
      .send({ startMinute: 900 })
      .expect(400);
    expect(broken.body.error.code).toBe('VALIDATION_FAILED');
    await as(who, 'delete', `/planner/blocks/${block.id}?expectedVersion=1`).expect(409);
    await as(who, 'delete', `/planner/blocks/${block.id}?expectedVersion=2`).expect(204);
    expect((await view(who)).blocks).toEqual([]);
  });

  it('validates input: ranges ≤ 14 days, times within a day, kinds and task links', async () => {
    const who = await signedUp('validate');
    await as(who, 'get', '/planner?from=2030-01-01&to=2030-01-15').expect(400);
    await as(who, 'get', '/planner?from=2030-01-02&to=2030-01-01').expect(400);
    await createBlock(
      who,
      { date: MON, startMinute: 1400, endMinute: 1450, kind: 'focus', title: 'x' },
      400,
    );
    await createBlock(
      who,
      { date: MON, startMinute: 600, endMinute: 600, kind: 'focus', title: 'x' },
      400,
    );
    await createBlock(who, { date: MON, startMinute: 600, endMinute: 660 }, 400);
    await createBlock(who, { date: MON, startMinute: 600, endMinute: 660, kind: 'focus' }, 400);
    const ends = await createBlock(who, {
      date: MON,
      startMinute: 1380,
      endMinute: 1440,
      kind: 'focus',
      title: 'Late',
    });
    expect(ends.endMinute).toBe(1440);
  });

  it('archived and deleted tasks cannot be planned; existing blocks show the task state; a purge unlinks', async () => {
    const who = await signedUp('links');
    const task = await createTask(who);
    const block = await createBlock(who, {
      date: MON,
      startMinute: 600,
      endMinute: 630,
      taskId: task.id,
    });
    await as(who, 'post', `/tasks/${task.id}/archive`).expect(200);
    const archived = await createBlock(
      who,
      { date: MON, startMinute: 700, endMinute: 730, taskId: task.id },
      409,
    );
    expect((archived as unknown as { error: { code: string } }).error.code).toBe('TASK_ARCHIVED');
    expect((await view(who)).blocks[0]!.task!.state).toBe('archived');
    await as(who, 'post', `/tasks/${task.id}/restore`).expect(200);
    await as(who, 'delete', `/tasks/${task.id}`).expect(204);
    expect((await view(who)).blocks[0]!.task!.state).toBe('deleted');
    await createBlock(who, { date: MON, startMinute: 700, endMinute: 730, taskId: task.id }, 404);
    // The daily purge erases the task: the block stays, unlinked, with its own title.
    await db.task.delete({ where: { id: task.id } });
    const after = (await view(who)).blocks[0]!;
    expect(after).toMatchObject({
      id: block.id,
      kind: 'task',
      taskId: null,
      task: null,
      title: 'Write report',
    });
    // Changing the kind unlinks; a task block can be re-linked to another task.
    const other = await createTask(who, { title: 'Other' });
    const relinked = (
      await as(who, 'patch', `/planner/blocks/${block.id}`).send({ taskId: other.id }).expect(200)
    ).body as PlannerBlock;
    expect(relinked).toMatchObject({ taskId: other.id, title: 'Other' });
    const focus = (
      await as(who, 'patch', `/planner/blocks/${block.id}`).send({ kind: 'focus' }).expect(200)
    ).body as PlannerBlock;
    expect(focus).toMatchObject({ kind: 'focus', taskId: null });
  });

  it('keeps every route owner-scoped: another user’s block or task answers 404', async () => {
    const owner = await signedUp('owner');
    const intruder = await signedUp('intruder');
    const task = await createTask(owner);
    const block = await createBlock(owner, {
      date: MON,
      startMinute: 600,
      endMinute: 630,
      taskId: task.id,
    });
    await as(intruder, 'patch', `/planner/blocks/${block.id}`)
      .send({ startMinute: 540 })
      .expect(404);
    await as(intruder, 'delete', `/planner/blocks/${block.id}`).expect(404);
    await createBlock(
      intruder,
      { date: MON, startMinute: 600, endMinute: 630, taskId: task.id },
      404,
    );
    expect((await view(intruder)).blocks).toEqual([]);
    expect((await view(owner)).blocks).toHaveLength(1);
    // Signed out: 401; without CSRF: 403.
    await http().get(`/api/v1/planner?from=${MON}&to=${MON}`).expect(401);
    await http()
      .post('/api/v1/planner/blocks')
      .set('Cookie', owner.cookie)
      .set('Origin', ORIGIN)
      .send({ date: MON, startMinute: 600, endMinute: 630, kind: 'focus', title: 'x' })
      .expect(403);
  });

  it('saves available hours per weekday; days off and the new window drive the conflicts', async () => {
    const who = await signedUp('hours');
    const days = [1, 2, 3, 4, 5, 6, 7].map((weekday) =>
      weekday === 2
        ? { weekday, startMinute: null, endMinute: null }
        : { weekday, startMinute: 480, endMinute: 960 },
    );
    const saved = (await as(who, 'put', '/planner/availability').send({ days }).expect(200)).body;
    expect(saved).toEqual({ isDefault: false, days });
    expect((await as(who, 'get', '/planner/availability').expect(200)).body).toEqual(saved);
    const block = await createBlock(who, {
      date: TUE,
      startMinute: 600,
      endMinute: 630,
      kind: 'focus',
      title: 'x',
    });
    const v = await view(who);
    expect(v.days.map((d) => [d.startMinute, d.endMinute, d.availableMinutes])).toEqual([
      [480, 960, 480],
      [null, null, 0],
    ]);
    expect(v.conflicts).toEqual([
      { type: 'outside_availability', date: TUE, blockIds: [block.id] },
      { type: 'over_capacity', date: TUE, blockIds: [] },
    ]);
    await as(who, 'put', '/planner/availability')
      .send({ days: days.map((d) => (d.weekday === 1 ? { ...d, endMinute: 400 } : d)) })
      .expect(400);
    await as(who, 'put', '/planner/availability')
      .send({ days: days.slice(1) })
      .expect(400);
  });

  it('enforces the database rules and the per-day cap', async () => {
    const who = await signedUp('checks');
    await expect(
      db.plannerBlock.create({
        data: {
          userId: who.id,
          date: new Date(`${MON}T00:00:00Z`),
          startMinute: 600,
          endMinute: 590,
          title: 'x',
          kind: 'focus',
        },
      }),
    ).rejects.toThrow();
    await expect(
      db.plannerBlock.create({
        data: {
          userId: who.id,
          date: new Date(`${MON}T00:00:00Z`),
          startMinute: 600,
          endMinute: 1441,
          title: 'x',
          kind: 'focus',
        },
      }),
    ).rejects.toThrow();
    await db.plannerBlock.createMany({
      data: Array.from({ length: 50 }, (_, i) => ({
        userId: who.id,
        date: new Date(`${MON}T00:00:00Z`),
        startMinute: i * 10,
        endMinute: i * 10 + 10,
        title: `b${i}`,
        kind: 'focus' as const,
      })),
    });
    const full = await as(who, 'post', '/planner/blocks')
      .send({ date: MON, startMinute: 900, endMinute: 910, kind: 'focus', title: 'one more' })
      .expect(409);
    expect(full.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'block_limit', limit: 50 },
    });
  });
});
