import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { PlannerBlock, Review, ReviewList, ReviewPreview, Task } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P4-09, ADR-0047): reviews through the whole app on a real PostgreSQL +
// Redis — live planned-vs-actual metrics (completion by local date in the profile time zone),
// drafts saved and edited, completion freezing the metrics, history paging, owner scoping (404),
// expectedVersion, periods not started, and the CHECKs.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
// Past dates (a review needs a period that has started). 2026-01-07 is a Wednesday.
const DAY = '2026-01-07';
const PREV = '2026-01-06';

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('reviews (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, timezone = 'Asia/Tehran') {
    const email = `reviews.${label}.${Date.now()}.${++seq}@example.test`;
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
  const createBlock = async (who: Signed, body: Record<string, unknown>) =>
    (await as(who, 'post', '/planner/blocks').send(body).expect(201)).body as PlannerBlock;
  const completedAt = (who: Signed, taskId: string, at: string) =>
    db.task.update({
      where: { id: taskId, userId: who.id },
      data: { status: 'completed', completedAt: new Date(at) },
    });
  const preview = async (who: Signed, kind = 'daily', date = DAY) =>
    (await as(who, 'get', `/reviews/preview?kind=${kind}&date=${date}`).expect(200))
      .body as ReviewPreview;
  const save = async (who: Signed, body: Record<string, unknown>, status = 200) =>
    (
      await as(who, 'put', '/reviews')
        .send({ kind: 'daily', date: DAY, ...body })
        .expect(status)
    ).body as Review;

  /** A day with two planned tasks (one done), an unplanned completion and an overdue task. */
  async function plannedDay(who: Signed) {
    const a = await createTask(who, {
      title: 'Planned and done',
      estimatedMinutes: 60,
      actualMinutes: 75,
    });
    const b = await createTask(who, { title: 'Planned, still open' });
    const c = await createTask(who, { title: 'Unplanned, done just after midnight' });
    const d = await createTask(who, { title: 'Done the next local day' });
    const e = await createTask(who, { title: 'Overdue', dueDate: PREV });
    await createBlock(who, { date: DAY, startMinute: 540, endMinute: 600, taskId: a.id });
    await createBlock(who, { date: DAY, startMinute: 600, endMinute: 630, taskId: b.id });
    await createBlock(who, {
      date: DAY,
      startMinute: 660,
      endMinute: 750,
      kind: 'focus',
      title: 'Deep work',
    });
    await createBlock(who, {
      date: DAY,
      startMinute: 750,
      endMinute: 765,
      kind: 'break',
      title: 'Tea',
    });
    // Asia/Tehran is UTC+03:30: 20:00Z = 23:30 on DAY; 21:00Z the evening before = 00:30 on DAY;
    // 21:00Z on DAY = 00:30 the next local day (outside the period).
    await completedAt(who, a.id, `${DAY}T20:00:00Z`);
    await completedAt(who, c.id, `${PREV}T21:00:00Z`);
    await completedAt(who, d.id, `${DAY}T21:00:00Z`);
    return { a, b, c, d, e };
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}reviews`;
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

  it('previews live planned-vs-actual metrics, completion judged by the local date', async () => {
    const who = await signedUp('preview');
    await plannedDay(who);
    const p = await preview(who);
    expect(p).toMatchObject({ kind: 'daily', periodStart: DAY, periodEnd: DAY, review: null });
    expect(p.timeZone).toBe('Asia/Tehran');
    expect(p.metrics).toMatchObject({
      metricsVersion: 1,
      period: { kind: 'daily', startDate: DAY, endDate: DAY },
      referenceDate: '2026-01-08',
      planned: {
        totalMinutes: 195,
        byKind: { task: 90, focus: 90, break: 15, event: 0 },
        blockCount: 4,
        availableMinutes: 480,
      },
      plannedTasks: {
        planned: 2,
        done: 1,
        notDone: 1,
        completionRate: 50,
        doneMinutes: 60,
        notDoneMinutes: 30,
      },
      completed: { total: 2, planned: 1, unplanned: 1 },
      estimates: { count: 1, estimatedMinutes: 60, actualMinutes: 75, differenceMinutes: 15 },
      overdueOpen: 1,
      conflicts: { total: 0 },
    });
    // The week (Monday start for an English sign-up) holds the same work.
    const week = await preview(who, 'weekly');
    expect(week).toMatchObject({ periodStart: '2026-01-05', periodEnd: '2026-01-11' });
    expect(week.metrics.days).toHaveLength(7);
    expect(week.metrics.completed.total).toBe(3);
    // A Saturday week start moves the period.
    await db.userPreference.update({ where: { userId: who.id }, data: { weekStart: 'saturday' } });
    expect((await preview(who, 'weekly')).periodStart).toBe('2026-01-03');
  });

  it('saves a draft, completes it (metrics frozen) and keeps answers editable', async () => {
    const who = await signedUp('flow');
    const { b } = await plannedDay(who);
    const draft = await save(who, { wentWell: '  Deep work block  ', rating: 4 });
    expect(draft).toMatchObject({
      kind: 'daily',
      periodStart: DAY,
      periodEnd: DAY,
      status: 'draft',
      completedAt: null,
      answers: { wentWell: 'Deep work block', wentBadly: null, lessons: null, nextFocus: null },
      rating: 4,
      version: 1,
    });
    expect(draft.metrics?.plannedTasks.completionRate).toBe(50);
    // Saving the same values changes nothing; a new answer bumps the version.
    expect((await save(who, { wentWell: 'Deep work block' })).version).toBe(1);
    const v2 = await save(who, { lessons: 'Start earlier', expectedVersion: 1 });
    expect(v2).toMatchObject({
      version: 2,
      answers: { wentWell: 'Deep work block', lessons: 'Start earlier' },
    });
    const stale = await as(who, 'put', '/reviews')
      .send({ kind: 'daily', date: DAY, lessons: 'x', expectedVersion: 1 })
      .expect(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: 2 },
    });

    const done = (
      await as(who, 'post', `/reviews/${draft.id}/complete`)
        .send({ expectedVersion: 2 })
        .expect(200)
    ).body as Review;
    expect(done.status).toBe('completed');
    expect(done.completedAt).not.toBeNull();
    expect(done.version).toBe(3);
    expect(done.metrics?.plannedTasks).toMatchObject({ done: 1, completionRate: 50 });
    // Completing again changes nothing.
    expect(
      (await as(who, 'post', `/reviews/${draft.id}/complete`).send({}).expect(200)).body.version,
    ).toBe(3);

    // Later work does not move the frozen numbers; the preview stays live.
    await completedAt(who, b.id, `${DAY}T10:00:00Z`);
    const read = (await as(who, 'get', `/reviews/${draft.id}`).expect(200)).body as Review;
    expect(read.metrics?.plannedTasks.completionRate).toBe(50);
    const live = await preview(who);
    expect(live.metrics.plannedTasks.completionRate).toBe(100);
    expect(live.review?.metrics?.plannedTasks.completionRate).toBe(50);

    // Answers stay editable after completion.
    const edited = await save(who, { nextFocus: 'Finish the report', rating: null });
    expect(edited).toMatchObject({
      status: 'completed',
      rating: null,
      answers: { nextFocus: 'Finish the report' },
      version: 4,
    });
    expect(edited.metrics?.plannedTasks.completionRate).toBe(50);
  });

  it('refuses a period that has not started and malformed input', async () => {
    const who = await signedUp('rules');
    const future = await as(who, 'put', '/reviews')
      .send({ kind: 'daily', date: '2099-01-01' })
      .expect(409);
    expect(future.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'period_not_started' },
    });
    await as(who, 'put', '/reviews').send({ kind: 'daily', date: DAY, rating: 9 }).expect(400);
    await as(who, 'put', '/reviews').send({ kind: 'monthly', date: DAY }).expect(400);
    await as(who, 'put', '/reviews')
      .send({ kind: 'daily', date: DAY, wentWell: 'x'.repeat(2001) })
      .expect(400);
    await as(who, 'get', '/reviews/preview?kind=yearly').expect(400);
    await as(who, 'get', '/reviews?limit=99').expect(400);
    // A save that expects a version for a review that does not exist answers 404.
    await as(who, 'put', '/reviews')
      .send({ kind: 'daily', date: DAY, expectedVersion: 1 })
      .expect(404);
  });

  it('lists reviews newest first with paging, and deletes', async () => {
    const who = await signedUp('list');
    for (const date of ['2026-01-01', '2026-01-02', '2026-01-03', DAY]) await save(who, { date });
    await save(who, { kind: 'weekly', date: DAY });
    const first = (await as(who, 'get', '/reviews?limit=2').expect(200)).body as ReviewList;
    // DAY holds one daily review, its week starts 2026-01-05.
    expect(first.items.map((r) => [r.kind, r.periodStart])).toEqual([
      ['daily', DAY],
      ['weekly', '2026-01-05'],
    ]);
    expect(first.items.every((r) => r.metrics === null)).toBe(true);
    expect(first.nextBefore).toBe('2026-01-05');
    const next = (await as(who, 'get', `/reviews?limit=2&before=${first.nextBefore}`).expect(200))
      .body as ReviewList;
    expect(next.items.map((r) => r.periodStart)).toEqual(['2026-01-03', '2026-01-02']);
    const weekly = (await as(who, 'get', '/reviews?kind=weekly').expect(200)).body as ReviewList;
    expect(weekly.items).toHaveLength(1);
    expect(weekly.nextBefore).toBeNull();
    const id = first.items[0]!.id;
    await as(who, 'delete', `/reviews/${id}?expectedVersion=7`).expect(409);
    await as(who, 'delete', `/reviews/${id}?expectedVersion=1`).expect(204);
    await as(who, 'get', `/reviews/${id}`).expect(404);
  });

  it('keeps every route owner-scoped: another user’s review answers 404', async () => {
    const owner = await signedUp('owner');
    const other = await signedUp('other');
    const review = await save(owner, { wentWell: 'mine' });
    await as(other, 'get', `/reviews/${review.id}`).expect(404);
    await as(other, 'post', `/reviews/${review.id}/complete`).send({}).expect(404);
    await as(other, 'delete', `/reviews/${review.id}`).expect(404);
    expect(((await as(other, 'get', '/reviews').expect(200)).body as ReviewList).items).toEqual([]);
    expect((await preview(other)).review).toBeNull();
    // The other user's save of the same period is their own review.
    const theirs = await save(other, { wentWell: 'theirs' });
    expect(theirs.id).not.toBe(review.id);
    expect(
      ((await as(owner, 'get', `/reviews/${review.id}`).expect(200)).body as Review).answers
        .wentWell,
    ).toBe('mine');
  });

  it('enforces the database rules', async () => {
    const who = await signedUp('checks');
    const base = {
      userId: who.id,
      kind: 'daily' as const,
      periodStart: new Date(`${DAY}T00:00:00Z`),
      periodEnd: new Date(`${DAY}T00:00:00Z`),
    };
    await expect(
      db.review.create({ data: { ...base, periodEnd: new Date(`${PREV}T00:00:00Z`) } }),
    ).rejects.toThrow();
    await expect(db.review.create({ data: { ...base, kind: 'weekly' } })).rejects.toThrow();
    await expect(db.review.create({ data: { ...base, rating: 6 } })).rejects.toThrow();
    await expect(db.review.create({ data: { ...base, status: 'completed' } })).rejects.toThrow();
    await expect(db.review.create({ data: { ...base, metrics: { x: 1 } } })).rejects.toThrow();
    await expect(
      db.review.create({ data: { ...base, lessons: 'x'.repeat(2001) } }),
    ).rejects.toThrow();
    await db.review.create({ data: base });
    await expect(db.review.create({ data: base })).rejects.toThrow();
  });
});
