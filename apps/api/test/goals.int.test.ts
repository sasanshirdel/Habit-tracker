import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { addDays, localDateAt } from '@habit/habit-engine';
import type { Goal } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { UserDataExportRegistry, UserDataExportService } from '../src/data-export/index.js';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import {
  GoalPurgeService,
  GoalService,
  GoalWriteError,
  GoalsDataExportContributor,
} from '../src/modules/goals/index.js';
import { AccountPurgeService } from '../src/modules/identity/index.js';
import { assignPlan } from './integration/plans.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P4-01, ADR-0039): the goals API through the whole app on a real PostgreSQL
// + Redis — session, CSRF, validation, error envelope, owner scoping (a cross-user 404 for every
// route), filters and sorts, status changes, optimistic concurrency, archive / restore / delete /
// undelete / purge, database CHECKs, the category link, export contents and the account purge.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const ZONE = 'Asia/Tehran';
const DAY_MS = 86_400_000;

type Method = 'get' | 'post' | 'patch' | 'delete';

describe('goals API (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());
  const today = () => localDateAt(new Date(), ZONE);

  async function signedUp(label: string) {
    const email = `goals.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'fa', timezone: ZONE })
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

  const as = (who: Signed, method: Method, path: string, options: { csrf?: boolean } = {}) => {
    const req = http()[method](`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);
    if (method !== 'get' && options.csrf !== false) req.set('X-CSRF-Token', who.csrf);
    return req;
  };
  const createGoal = async (who: Signed, body: Record<string, unknown> = {}) =>
    (
      await as(who, 'post', '/goals')
        .send({ title: 'Run', type: 'health', ...body })
        .expect(201)
    ).body as Goal;
  const titles = async (who: Signed, query = '') =>
    ((await as(who, 'get', `/goals${query}`).expect(200)).body.data as Goal[]).map((g) => g.title);

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}goals`;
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

  it('every route needs a session, and every write the CSRF token', async () => {
    const who = await signedUp('guard');
    const goal = await createGoal(who);
    const routes: [Method, string][] = [
      ['get', '/goals'],
      ['post', '/goals'],
      ['get', `/goals/${goal.id}`],
      ['patch', `/goals/${goal.id}`],
      ['delete', `/goals/${goal.id}`],
      ['post', `/goals/${goal.id}/archive`],
      ['post', `/goals/${goal.id}/restore`],
      ['post', `/goals/${goal.id}/undelete`],
    ];
    for (const [method, path] of routes) {
      const anonymous = await http()[method](`/api/v1${path}`).set('Origin', ORIGIN).send({});
      expect(anonymous.status, `${method} ${path}`).toBe(401);
      expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');
      if (method !== 'get') {
        const res = await as(who, method, path, { csrf: false }).send({});
        expect(res.status, `${method} ${path} without CSRF`).toBe(403);
        expect(res.body.error.code).toBe('CSRF_FAILED');
      }
    }
    expect((await as(who, 'get', `/goals/${goal.id}`).expect(200)).body.version).toBe(1);
  });

  it('another user’s goal answers 404 on every route and is never changed', async () => {
    const alice = await signedUp('alice');
    const mallory = await signedUp('mallory');
    const goal = await createGoal(alice, { title: 'Private plan' });
    const deleted = await createGoal(alice, { title: 'Deleted plan' });
    await as(alice, 'delete', `/goals/${deleted.id}`).expect(204);
    const attempts: [Method, string, Record<string, unknown>?][] = [
      ['get', `/goals/${goal.id}`],
      ['patch', `/goals/${goal.id}`, { title: 'Hijacked' }],
      ['patch', `/goals/${goal.id}`, { status: 'completed' }],
      ['delete', `/goals/${goal.id}`],
      ['post', `/goals/${goal.id}/archive`],
      ['post', `/goals/${goal.id}/restore`],
      ['post', `/goals/${deleted.id}/undelete`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await as(mallory, method, path).send(body ?? {});
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    expect(await titles(mallory)).toEqual([]);
    expect(await titles(mallory, '?state=deleted')).toEqual([]);
    // A category of someone else cannot be attached.
    const category = await as(alice, 'post', '/habit-categories')
      .send({ name: 'Mine' })
      .expect(201);
    const foreign = await as(mallory, 'post', '/goals')
      .send({ title: 'X', type: 'personal', categoryId: category.body.id })
      .expect(404);
    expect(foreign.body.error.code).toBe('NOT_FOUND');
    const stored = await db.goal.findUniqueOrThrow({ where: { id: goal.id } });
    expect(stored).toMatchObject({ title: 'Private plan', status: 'not_started', version: 1 });
    expect(stored.archivedAt).toBeNull();
    expect(
      (await db.goal.findUniqueOrThrow({ where: { id: deleted.id } })).deletedAt,
    ).not.toBeNull();
  });

  it('creates with defaults (today, medium, not started, private) and validates input', async () => {
    const who = await signedUp('create');
    const goal = await createGoal(who, { title: '  Read   12 books ', type: 'learning' });
    expect(goal).toMatchObject({
      title: 'Read 12 books',
      type: 'learning',
      customType: null,
      startDate: today(),
      targetDate: null,
      priority: 'medium',
      status: 'not_started',
      visibility: 'private',
      completedAt: null,
      version: 1,
      archivedAt: null,
      deletedAt: null,
    });
    const full = await createGoal(who, {
      title: 'Save for a bike',
      type: 'numeric',
      description: 'Line one\r\nLine two ',
      successCriteria: '2,500 saved by spring',
      targetValue: 2500.25,
      targetUnit: 'USD',
      startDate: addDays(today(), -10),
      targetDate: addDays(today(), 100),
      priority: 'critical',
      status: 'completed',
    });
    expect(full).toMatchObject({
      description: 'Line one\nLine two',
      targetValue: 2500.25,
      targetUnit: 'USD',
      priority: 'critical',
      status: 'completed',
    });
    expect(full.completedAt).not.toBeNull();
    const bad = async (body: Record<string, unknown>, field: string) => {
      const res = await as(who, 'post', '/goals').send(body).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.details.issues.map((i: { field: string }) => i.field)).toContain(
        `body.${field}`,
      );
    };
    await bad({ title: '', type: 'health' }, 'title');
    await bad({ title: 'X', type: 'dream' }, 'type');
    await bad({ title: 'X', type: 'custom' }, 'customType');
    await bad({ title: 'X', type: 'numeric' }, 'targetValue');
    await bad({ title: 'X', type: 'health', targetUnit: 'km' }, 'targetUnit');
    await bad(
      { title: 'X', type: 'health', startDate: '2026-12-10', targetDate: '2026-12-09' },
      'targetDate',
    );
    // targetDate before the defaulted start date (today) is refused by the service.
    await bad({ title: 'X', type: 'health', targetDate: addDays(today(), -1) }, 'targetDate');
    await bad({ title: 'X', type: 'health', visibility: 'public' }, 'visibility');
    expect(await db.goal.count({ where: { userId: who.id } })).toBe(2);
  });

  it('lists with filters and sorts; archived and deleted goals only in their own lists', async () => {
    const who = await signedUp('list');
    // More open goals than the free limit of 3 (ADR-0075): the user is on pro.
    await assignPlan(db, who.id);
    const t = today();
    const category = (
      await as(who, 'post', '/habit-categories').send({ name: 'Health' }).expect(201)
    ).body as { id: string };
    await createGoal(who, { title: 'Low late', priority: 'low', targetDate: addDays(t, 90) });
    await createGoal(who, { title: 'High soon', priority: 'high', targetDate: addDays(t, 5) });
    await createGoal(who, {
      title: 'High none',
      priority: 'high',
      type: 'financial',
      categoryId: category.id,
    });
    const crit = await createGoal(who, {
      title: 'Critical',
      priority: 'critical',
      status: 'in_progress',
    });
    const arch = await createGoal(who, { title: 'Archived' });
    await as(who, 'post', `/goals/${arch.id}/archive`).expect(200);
    const del = await createGoal(who, { title: 'Deleted' });
    await as(who, 'delete', `/goals/${del.id}`).expect(204);

    expect(await titles(who)).toEqual(['Critical', 'High soon', 'High none', 'Low late']);
    expect(await titles(who, '?sort=target_date')).toEqual([
      'High soon',
      'Low late',
      'Critical',
      'High none',
    ]);
    expect((await titles(who, '?sort=created')).slice(0, 2)).toEqual(['Critical', 'High none']);
    expect(await titles(who, '?status=in_progress')).toEqual([crit.title]);
    expect(await titles(who, '?type=financial')).toEqual(['High none']);
    expect(await titles(who, `?categoryId=${category.id}`)).toEqual(['High none']);
    expect(await titles(who, '?categoryId=none')).toHaveLength(3);
    expect(await titles(who, '?state=archived')).toEqual(['Archived']);
    expect(await titles(who, '?state=deleted')).toEqual(['Deleted']);
    const res = await as(who, 'get', '/goals').expect(200);
    expect(res.body.truncated).toBe(false);
    await as(who, 'get', '/goals?sort=title').expect(400);
    await as(who, 'get', '/goals?limit=5').expect(400);
  });

  it('edits and status changes: completedAt, merged rules, no-op never conflicts, version guard', async () => {
    const who = await signedUp('edit');
    const goal = await createGoal(who, { type: 'custom', customType: 'Family' });
    // No-op with a stale version: answered as is.
    const same = await as(who, 'patch', `/goals/${goal.id}`)
      .send({ title: 'Run', expectedVersion: 99 })
      .expect(200);
    expect(same.body.version).toBe(1);
    const stale = await as(who, 'patch', `/goals/${goal.id}`)
      .send({ title: 'Run far', expectedVersion: 99 })
      .expect(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: 1 },
    });

    const done = await as(who, 'patch', `/goals/${goal.id}`)
      .send({ status: 'completed', expectedVersion: 1 })
      .expect(200);
    expect(done.body).toMatchObject({ status: 'completed', version: 2 });
    expect(done.body.completedAt).not.toBeNull();
    const reopened = await as(who, 'patch', `/goals/${goal.id}`)
      .send({ status: 'in_progress' })
      .expect(200);
    expect(reopened.body).toMatchObject({ status: 'in_progress', completedAt: null, version: 3 });

    // Leaving `custom` drops the label; a numeric type needs an amount on the merged goal.
    const typed = await as(who, 'patch', `/goals/${goal.id}`).send({ type: 'health' }).expect(200);
    expect(typed.body).toMatchObject({ type: 'health', customType: null });
    const numeric = await as(who, 'patch', `/goals/${goal.id}`)
      .send({ type: 'numeric' })
      .expect(400);
    expect(numeric.body.error.details.issues[0].field).toBe('body.targetValue');
    await as(who, 'patch', `/goals/${goal.id}`)
      .send({ type: 'numeric', targetValue: 10, targetUnit: 'km' })
      .expect(200);
    // Clearing the amount of a numeric goal is refused; a target date before the start too.
    await as(who, 'patch', `/goals/${goal.id}`).send({ targetValue: null }).expect(400);
    const dates = await as(who, 'patch', `/goals/${goal.id}`)
      .send({ targetDate: addDays(goal.startDate, -1) })
      .expect(400);
    expect(dates.body.error.details.issues[0].field).toBe('body.targetDate');
    await as(who, 'patch', `/goals/${goal.id}`).send({}).expect(400);
    await as(who, 'patch', `/goals/${goal.id}`).send({ visibility: 'private' }).expect(400);
  });

  it('archive makes a goal read-only until restored; concurrent edits never lose a version', async () => {
    const who = await signedUp('archive');
    const goal = await createGoal(who);
    const archived = await as(who, 'post', `/goals/${goal.id}/archive?expectedVersion=1`).expect(
      200,
    );
    expect(archived.body.archivedAt).not.toBeNull();
    expect(
      (await as(who, 'post', `/goals/${goal.id}/archive?expectedVersion=1`).expect(200)).body
        .version,
    ).toBe(2);
    const refused = await as(who, 'patch', `/goals/${goal.id}`)
      .send({ title: 'Changed' })
      .expect(409);
    expect(refused.body.error.code).toBe('GOAL_ARCHIVED');
    // A no-op edit of an archived goal is fine.
    await as(who, 'patch', `/goals/${goal.id}`).send({ title: 'Run' }).expect(200);
    await as(who, 'get', `/goals/${goal.id}`).expect(200);
    expect(
      (await as(who, 'post', `/goals/${goal.id}/restore?expectedVersion=1`).expect(409)).body.error
        .code,
    ).toBe('VERSION_CONFLICT');
    const restored = await as(who, 'post', `/goals/${goal.id}/restore`).expect(200);
    expect(restored.body).toMatchObject({ archivedAt: null, version: 3 });
    await as(who, 'post', `/goals/${goal.id}/restore`).expect(200); // no-op

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        as(who, 'patch', `/goals/${goal.id}`).send({ title: `T${i}`, expectedVersion: 3 }),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);
    expect((await db.goal.findUniqueOrThrow({ where: { id: goal.id } })).version).toBe(4);
  });

  it('delete is soft and restorable for 30 days; the purge then erases the goal', async () => {
    const who = await signedUp('delete');
    const goal = await createGoal(who);
    expect(
      (await as(who, 'delete', `/goals/${goal.id}?expectedVersion=9`).expect(409)).body.error.code,
    ).toBe('VERSION_CONFLICT');
    await as(who, 'delete', `/goals/${goal.id}?expectedVersion=1`).expect(204);
    await as(who, 'delete', `/goals/${goal.id}`).expect(204); // again: no-op
    await as(who, 'get', `/goals/${goal.id}`).expect(404);
    await as(who, 'patch', `/goals/${goal.id}`).send({ title: 'x' }).expect(404);
    await as(who, 'post', `/goals/${goal.id}/archive`).expect(404);
    const back = await as(who, 'post', `/goals/${goal.id}/undelete`).expect(200);
    expect(back.body).toMatchObject({ deletedAt: null, version: 3 });
    expect((await as(who, 'post', `/goals/${goal.id}/undelete`).expect(200)).body.version).toBe(3);

    await as(who, 'delete', `/goals/${goal.id}`).expect(204);
    await db.goal.update({
      where: { id: goal.id },
      data: { deletedAt: new Date(Date.now() - 31 * DAY_MS) },
    });
    await as(who, 'post', `/goals/${goal.id}/undelete`).expect(404);
    await as(who, 'delete', `/goals/${goal.id}`).expect(404);
    expect(await titles(who, '?state=deleted')).toEqual([]);
    const recent = await createGoal(who, { title: 'Recent' });
    await as(who, 'delete', `/goals/${recent.id}`).expect(204);
    const purged = await new GoalPurgeService(db as unknown as PrismaService).purge(new Date(), 1);
    expect(purged).toBeGreaterThanOrEqual(1);
    expect(await db.goal.count({ where: { id: goal.id } })).toBe(0);
    expect(await db.goal.count({ where: { id: recent.id } })).toBe(1);
  });

  it('deleting a category leaves its goals uncategorised; malformed ids are 400 or 404', async () => {
    const who = await signedUp('category');
    const category = (await as(who, 'post', '/habit-categories').send({ name: 'Work' }).expect(201))
      .body as { id: string };
    const goal = await createGoal(who, { categoryId: category.id });
    expect(goal.categoryId).toBe(category.id);
    await as(who, 'delete', `/habit-categories/${category.id}`).expect(204);
    const after = await as(who, 'get', `/goals/${goal.id}`).expect(200);
    expect(after.body).toMatchObject({ categoryId: null, version: 1 });
    await as(who, 'get', '/goals/not-a-uuid').expect(400);
    await as(who, 'get', `/goals/${randomUUID()}`).expect(404);
    await as(who, 'patch', `/goals/${goal.id}`).send({ categoryId: randomUUID() }).expect(404);
  });

  it('the database enforces the goal rules too (CHECKs)', async () => {
    const who = await signedUp('checks');
    const base = { userId: who.id, title: 'T', startDate: new Date('2026-12-01T00:00:00Z') };
    await expect(db.goal.create({ data: { ...base, type: 'custom' } })).rejects.toThrow();
    await expect(db.goal.create({ data: { ...base, type: 'numeric' } })).rejects.toThrow();
    await expect(
      db.goal.create({ data: { ...base, type: 'health', targetUnit: 'km' } }),
    ).rejects.toThrow();
    await expect(
      db.goal.create({
        data: { ...base, type: 'health', targetDate: new Date('2026-11-30T00:00:00Z') },
      }),
    ).rejects.toThrow();
    await expect(
      db.goal.create({ data: { ...base, type: 'health', status: 'completed' } }),
    ).rejects.toThrow();
    await expect(
      db.goal.create({ data: { ...base, type: 'health', title: '' } }),
    ).rejects.toThrow();
    const ok = await db.goal.create({ data: { ...base, type: 'health' } });
    expect(ok.visibility).toBe('private');
  });

  it('the service refuses a conflicting write with a typed error', async () => {
    const who = await signedUp('service');
    const goal = await createGoal(who);
    const service = new GoalService(db as unknown as PrismaService);
    await expect(
      service.update(who.id, goal.id, { title: 'New', expectedVersion: 5 }),
    ).rejects.toBeInstanceOf(GoalWriteError);
  });

  it('the export carries every goal; the account purge erases them', async () => {
    const who = await signedUp('export');
    const kept = await createGoal(who, { title: 'Kept', successCriteria: 'Done when done' });
    const gone = await createGoal(who, { title: 'Gone' });
    await as(who, 'delete', `/goals/${gone.id}`).expect(204);
    const registry = new UserDataExportRegistry();
    new GoalsDataExportContributor(registry).onModuleInit();
    const file = await new UserDataExportService(
      db as unknown as PrismaService,
      registry,
    ).exportFor(who.id);
    const section = file.sections.goals as { goals: Goal[] };
    expect(section.goals.find((g) => g.id === kept.id)).toMatchObject({
      title: 'Kept',
      successCriteria: 'Done when done',
      visibility: 'private',
      deletedAt: null,
    });
    expect(section.goals.find((g) => g.id === gone.id)!.deletedAt).not.toBeNull();

    await db.user.update({
      where: { id: who.id },
      data: { deletedAt: new Date(Date.now() - 31 * DAY_MS) },
    });
    await new AccountPurgeService(db as unknown as PrismaService).purgeExpired();
    expect(await db.goal.count({ where: { userId: who.id } })).toBe(0);
  });
});
