import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Task, TaskTag } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { UserDataExportRegistry, UserDataExportService } from '../src/data-export/index.js';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { AccountPurgeService } from '../src/modules/identity/index.js';
import {
  TaskPurgeService,
  TaskService,
  TaskWriteError,
  TasksDataExportContributor,
} from '../src/modules/tasks/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P4-04, ADR-0040): the tasks API through the whole app on a real PostgreSQL
// + Redis — session, CSRF, validation, error envelope, owner scoping (a cross-user 404 for every
// route), filters, search and sorts, subtasks, checklists, tags, optimistic concurrency, archive /
// restore / delete / undelete / purge, database CHECKs, the category link, export and account purge.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const ZONE = 'Asia/Tehran';
const DAY_MS = 86_400_000;

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('tasks API (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `tasks.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'en', timezone: ZONE })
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
  const createTask = async (who: Signed, body: Record<string, unknown> = {}) =>
    (
      await as(who, 'post', '/tasks')
        .send({ title: 'Task', ...body })
        .expect(201)
    ).body as Task;
  const titles = async (who: Signed, query = '') =>
    ((await as(who, 'get', `/tasks${query}`).expect(200)).body.data as Task[]).map((t) => t.title);

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}tasks`;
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
    const task = await createTask(who, { tags: ['g'], checklist: [{ title: 'c' }] });
    const item = task.checklist[0]!.id;
    const tag = task.tags[0]!.id;
    const routes: [Method, string][] = [
      ['get', '/tasks'],
      ['post', '/tasks'],
      ['get', `/tasks/${task.id}`],
      ['patch', `/tasks/${task.id}`],
      ['delete', `/tasks/${task.id}`],
      ['post', `/tasks/${task.id}/archive`],
      ['post', `/tasks/${task.id}/restore`],
      ['post', `/tasks/${task.id}/undelete`],
      ['post', `/tasks/${task.id}/checklist`],
      ['put', `/tasks/${task.id}/checklist/order`],
      ['patch', `/tasks/${task.id}/checklist/${item}`],
      ['delete', `/tasks/${task.id}/checklist/${item}`],
      ['get', '/task-tags'],
      ['patch', `/task-tags/${tag}`],
      ['delete', `/task-tags/${tag}`],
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
    expect((await as(who, 'get', `/tasks/${task.id}`).expect(200)).body.version).toBe(1);
  });

  it('another user’s task, item or tag answers 404 on every route and is never changed', async () => {
    const alice = await signedUp('alice');
    const mallory = await signedUp('mallory');
    const task = await createTask(alice, {
      title: 'Private',
      tags: ['secret'],
      checklist: [{ title: 'a' }, { title: 'b' }],
    });
    const deleted = await createTask(alice, { title: 'Deleted' });
    await as(alice, 'delete', `/tasks/${deleted.id}`).expect(204);
    const [a, b] = task.checklist.map((i) => i.id);
    const tag = task.tags[0]!.id;
    const attempts: [Method, string, Record<string, unknown>?][] = [
      ['get', `/tasks/${task.id}`],
      ['patch', `/tasks/${task.id}`, { title: 'Hijacked' }],
      ['patch', `/tasks/${task.id}`, { status: 'completed' }],
      ['delete', `/tasks/${task.id}`],
      ['post', `/tasks/${task.id}/archive`],
      ['post', `/tasks/${task.id}/restore`],
      ['post', `/tasks/${deleted.id}/undelete`],
      ['post', `/tasks/${task.id}/checklist`, { title: 'x' }],
      ['put', `/tasks/${task.id}/checklist/order`, { itemIds: [b, a] }],
      ['patch', `/tasks/${task.id}/checklist/${a}`, { done: true }],
      ['delete', `/tasks/${task.id}/checklist/${a}`],
      ['patch', `/task-tags/${tag}`, { name: 'mine' }],
      ['delete', `/task-tags/${tag}`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await as(mallory, method, path).send(body ?? {});
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    // Someone else's parent or category cannot be used.
    await as(mallory, 'post', '/tasks').send({ title: 'x', parentId: task.id }).expect(404);
    const category = await as(alice, 'post', '/habit-categories')
      .send({ name: 'Mine' })
      .expect(201);
    await as(mallory, 'post', '/tasks')
      .send({ title: 'x', categoryId: category.body.id })
      .expect(404);
    // An item id of another task of the same user is not found either.
    const other = await createTask(alice, { checklist: [{ title: 'z' }] });
    await as(alice, 'patch', `/tasks/${task.id}/checklist/${other.checklist[0]!.id}`)
      .send({ done: true })
      .expect(404);
    expect(await titles(mallory)).toEqual([]);
    expect((await as(mallory, 'get', '/task-tags').expect(200)).body.data).toEqual([]);
    const stored = await as(alice, 'get', `/tasks/${task.id}`).expect(200);
    expect(stored.body).toMatchObject({ title: 'Private', status: 'todo', version: 1 });
    expect(stored.body.checklist.map((i: { done: boolean }) => i.done)).toEqual([false, false]);
    expect(stored.body.tags).toEqual([{ id: tag, name: 'secret' }]);
  });

  it('creates with defaults and every field; validates input', async () => {
    const who = await signedUp('create');
    const plain = await createTask(who, { title: '  Write   report ' });
    expect(plain).toMatchObject({
      title: 'Write report',
      parentId: null,
      categoryId: null,
      notes: null,
      status: 'todo',
      priority: 'medium',
      startDate: null,
      dueDate: null,
      estimatedMinutes: null,
      actualMinutes: null,
      completedAt: null,
      tags: [],
      checklist: [],
      subtasks: { total: 0, completed: 0 },
      version: 1,
      archivedAt: null,
      deletedAt: null,
    });
    const full = await createTask(who, {
      title: 'Launch',
      notes: 'Line one\r\nLine two ',
      status: 'completed',
      priority: 'critical',
      startDate: '2026-12-01',
      dueDate: '2026-12-03',
      estimatedMinutes: 120,
      actualMinutes: 95,
      tags: ['Work', 'work', 'Deep focus'],
      checklist: [{ title: 'Draft' }, { title: 'Review', done: true }],
    });
    expect(full).toMatchObject({
      notes: 'Line one\nLine two',
      status: 'completed',
      priority: 'critical',
      startDate: '2026-12-01',
      dueDate: '2026-12-03',
      estimatedMinutes: 120,
      actualMinutes: 95,
      checklist: [
        { title: 'Draft', done: false },
        { title: 'Review', done: true },
      ],
    });
    expect(full.tags.map((t) => t.name)).toEqual(['Deep focus', 'Work']);
    expect(full.completedAt).not.toBeNull();
    const bad = async (body: Record<string, unknown>, field: string) => {
      const res = await as(who, 'post', '/tasks').send(body).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.details.issues.map((i: { field: string }) => i.field)).toContain(
        `body.${field}`,
      );
    };
    await bad({ title: '' }, 'title');
    await bad({ title: 'X', status: 'archived' }, 'status');
    await bad({ title: 'X', priority: 'urgent' }, 'priority');
    await bad({ title: 'X', startDate: '2026-12-10', dueDate: '2026-12-09' }, 'dueDate');
    await bad({ title: 'X', estimatedMinutes: 0 }, 'estimatedMinutes');
    await bad({ title: 'X', actualMinutes: 2.5 }, 'actualMinutes');
    await bad({ title: 'X', notes: 'x'.repeat(5001) }, 'notes');
    await bad({ title: 'X', goalId: 'not-a-goal' }, 'goalId');
    await bad({ title: 'X', parentId: randomUUID(), goalId: randomUUID() }, 'goalId');
    await bad({ title: 'X', tags: Array.from({ length: 51 }, (_, i) => `t${i}`) }, 'tags');
    expect(await db.task.count({ where: { userId: who.id } })).toBe(2);
  });

  it('lists with filters, search and sorts; archived and deleted only in their own lists', async () => {
    const who = await signedUp('list');
    const category = (await as(who, 'post', '/habit-categories').send({ name: 'Work' }).expect(201))
      .body as { id: string };
    await createTask(who, { title: 'Low late', priority: 'low', dueDate: '2026-12-20' });
    await createTask(who, { title: 'High soon', priority: 'high', dueDate: '2026-12-05' });
    const tagged = await createTask(who, {
      title: 'High none 50%_off',
      priority: 'high',
      categoryId: category.id,
      tags: ['Errand'],
    });
    const crit = await createTask(who, {
      title: 'Critical',
      priority: 'critical',
      status: 'in_progress',
    });
    await createTask(who, { title: 'Child', parentId: crit.id, priority: 'low' });
    const arch = await createTask(who, { title: 'Archived' });
    await as(who, 'post', `/tasks/${arch.id}/archive`).expect(200);
    const del = await createTask(who, { title: 'Deleted' });
    await as(who, 'delete', `/tasks/${del.id}`).expect(204);

    expect(await titles(who, '?parentId=none')).toEqual([
      'Critical',
      'High soon',
      'High none 50%_off',
      'Low late',
    ]);
    expect(await titles(who)).toHaveLength(5);
    expect(await titles(who, `?parentId=${crit.id}`)).toEqual(['Child']);
    expect(await titles(who, '?sort=due_date&parentId=none')).toEqual([
      'High soon',
      'Low late',
      'Critical',
      'High none 50%_off',
    ]);
    expect((await titles(who, '?sort=created')).slice(0, 2)).toEqual(['Child', 'Critical']);
    expect(await titles(who, '?status=in_progress')).toEqual(['Critical']);
    expect(await titles(who, '?priority=low')).toEqual(['Low late', 'Child']);
    expect(await titles(who, `?categoryId=${category.id}`)).toEqual([tagged.title]);
    expect(await titles(who, '?categoryId=none')).toHaveLength(4);
    expect(await titles(who, `?tagId=${tagged.tags[0]!.id}`)).toEqual([tagged.title]);
    expect(await titles(who, '?dueFrom=2026-12-01&dueTo=2026-12-10')).toEqual(['High soon']);
    expect(await titles(who, '?q=HIGH')).toEqual(['High soon', tagged.title]);
    // LIKE wildcards are literal.
    expect(await titles(who, `?q=${encodeURIComponent('50%_')}`)).toEqual([tagged.title]);
    expect(await titles(who, `?q=${encodeURIComponent('%')}`)).toEqual([tagged.title]);
    expect(await titles(who, '?state=archived')).toEqual(['Archived']);
    expect(await titles(who, '?state=deleted')).toEqual(['Deleted']);
    const parent = (await as(who, 'get', `/tasks/${crit.id}`).expect(200)).body as Task;
    expect(parent.subtasks).toEqual({ total: 1, completed: 0 });
    expect((await as(who, 'get', '/tasks').expect(200)).body.truncated).toBe(false);
    await as(who, 'get', '/tasks?sort=title').expect(400);
    await as(who, 'get', '/tasks?limit=5').expect(400);
    await as(who, 'get', '/tasks?dueFrom=2026-12-10&dueTo=2026-12-01').expect(400);
  });

  it('edits: status, tags, merged date rule, no-op never conflicts, version guard', async () => {
    const who = await signedUp('edit');
    const task = await createTask(who, { startDate: '2026-12-01', tags: ['a'] });
    const same = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ title: 'Task', tags: ['A'], expectedVersion: 99 })
      .expect(200);
    expect(same.body.version).toBe(1);
    const stale = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ title: 'New', expectedVersion: 99 })
      .expect(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: 1 },
    });
    const done = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ status: 'completed', actualMinutes: 30, expectedVersion: 1 })
      .expect(200);
    expect(done.body).toMatchObject({ status: 'completed', actualMinutes: 30, version: 2 });
    expect(done.body.completedAt).not.toBeNull();
    const cancelled = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ status: 'cancelled' })
      .expect(200);
    expect(cancelled.body).toMatchObject({ status: 'cancelled', completedAt: null, version: 3 });
    const retagged = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ tags: ['b', 'C'] })
      .expect(200);
    expect(retagged.body.tags.map((t: { name: string }) => t.name)).toEqual(['b', 'C']);
    expect(retagged.body.version).toBe(4);
    const dates = await as(who, 'patch', `/tasks/${task.id}`)
      .send({ dueDate: '2026-11-30' })
      .expect(400);
    expect(dates.body.error.details.issues[0].field).toBe('body.dueDate');
    await as(who, 'patch', `/tasks/${task.id}`)
      .send({ startDate: null, dueDate: '2026-11-30' })
      .expect(200);
    await as(who, 'patch', `/tasks/${task.id}`).send({}).expect(400);
    await as(who, 'patch', `/tasks/${task.id}`).send({ parentId: randomUUID() }).expect(400);
    await as(who, 'patch', `/tasks/${task.id}`).send({ categoryId: randomUUID() }).expect(404);
    // The old tag stays in the user's list (unused).
    const tags = (await as(who, 'get', '/task-tags').expect(200)).body.data as TaskTag[];
    expect(tags.map((t) => [t.name, t.taskCount])).toEqual([
      ['a', 0],
      ['b', 1],
      ['C', 1],
    ]);
  });

  it('subtasks: one level, cap, archive/delete carry them, parent state guards', async () => {
    const who = await signedUp('subtasks');
    const parent = await createTask(who, { title: 'Parent' });
    const child = await createTask(who, { title: 'Child', parentId: parent.id });
    expect(child.parentId).toBe(parent.id);
    const nested = await as(who, 'post', '/tasks')
      .send({ title: 'x', parentId: child.id })
      .expect(400);
    expect(nested.body.error.details.issues[0].field).toBe('body.parentId');
    await as(who, 'patch', `/tasks/${child.id}`).send({ status: 'completed' }).expect(200);
    expect((await as(who, 'get', `/tasks/${parent.id}`).expect(200)).body.subtasks).toEqual({
      total: 1,
      completed: 1,
    });

    // Archive the parent: the child goes with it and comes back with it.
    await as(who, 'post', `/tasks/${parent.id}/archive`).expect(200);
    expect((await as(who, 'get', `/tasks/${child.id}`).expect(200)).body.archivedAt).not.toBeNull();
    const ro = await as(who, 'post', '/tasks')
      .send({ title: 'x', parentId: parent.id })
      .expect(409);
    expect(ro.body.error.code).toBe('TASK_ARCHIVED');
    const parentArchived = await as(who, 'post', `/tasks/${child.id}/restore`).expect(409);
    expect(parentArchived.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'parent_archived' },
    });
    await as(who, 'post', `/tasks/${parent.id}/restore`).expect(200);
    expect((await as(who, 'get', `/tasks/${child.id}`).expect(200)).body.archivedAt).toBeNull();

    // A subtask archived on its own stays archived when the parent is restored.
    const loner = await createTask(who, { title: 'Loner', parentId: parent.id });
    await as(who, 'post', `/tasks/${loner.id}/archive`).expect(200);
    await as(who, 'post', `/tasks/${parent.id}/archive`).expect(200);
    await as(who, 'post', `/tasks/${parent.id}/restore`).expect(200);
    expect((await as(who, 'get', `/tasks/${loner.id}`).expect(200)).body.archivedAt).not.toBeNull();

    // Delete the parent: children hidden, undelete brings them back.
    await as(who, 'delete', `/tasks/${parent.id}`).expect(204);
    await as(who, 'get', `/tasks/${child.id}`).expect(404);
    const parentDeleted = await as(who, 'post', `/tasks/${child.id}/undelete`).expect(409);
    expect(parentDeleted.body.error.details.reason).toBe('parent_deleted');
    await as(who, 'post', `/tasks/${parent.id}/undelete`).expect(200);
    await as(who, 'get', `/tasks/${child.id}`).expect(200);

    // Cap: 100 subtasks per task.
    const big = await createTask(who, { title: 'Big' });
    await db.task.createMany({
      data: Array.from({ length: 100 }, (_, i) => ({
        userId: who.id,
        parentId: big.id,
        title: `s${i}`,
      })),
    });
    const capped = await as(who, 'post', '/tasks')
      .send({ title: 'x', parentId: big.id })
      .expect(409);
    expect(capped.body.error.details).toMatchObject({ reason: 'subtask_limit', limit: 100 });
  });

  it('checklists: add, tick, rename, reorder, delete; cap; archived read-only; versions', async () => {
    const who = await signedUp('checklist');
    const task = await createTask(who, { checklist: [{ title: 'One' }, { title: 'Two' }] });
    const added = await as(who, 'post', `/tasks/${task.id}/checklist`)
      .send({ title: ' Three ', expectedVersion: 1 })
      .expect(201);
    expect(added.body.checklist.map((i: { title: string }) => i.title)).toEqual([
      'One',
      'Two',
      'Three',
    ]);
    expect(added.body.version).toBe(2);
    const [one, two, three] = (added.body as Task).checklist.map((i) => i.id);
    const ticked = await as(who, 'patch', `/tasks/${task.id}/checklist/${two}`)
      .send({ done: true, title: 'Two!' })
      .expect(200);
    expect(ticked.body.checklist[1]).toEqual({ id: two, title: 'Two!', done: true });
    // No-op with a stale version: answered as is.
    const noop = await as(who, 'patch', `/tasks/${task.id}/checklist/${two}`)
      .send({ done: true, expectedVersion: 1 })
      .expect(200);
    expect(noop.body.version).toBe(3);
    await as(who, 'patch', `/tasks/${task.id}/checklist/${two}`)
      .send({ done: false, expectedVersion: 1 })
      .expect(409);
    const mismatch = await as(who, 'put', `/tasks/${task.id}/checklist/order`)
      .send({ itemIds: [three, one] })
      .expect(409);
    expect(mismatch.body.error.code).toBe('ORDER_MISMATCH');
    const ordered = await as(who, 'put', `/tasks/${task.id}/checklist/order`)
      .send({ itemIds: [three, one, two] })
      .expect(200);
    expect(ordered.body.checklist.map((i: { id: string }) => i.id)).toEqual([three, one, two]);
    const removed = await as(
      who,
      'delete',
      `/tasks/${task.id}/checklist/${one}?expectedVersion=4`,
    ).expect(200);
    expect(removed.body.checklist.map((i: { id: string }) => i.id)).toEqual([three, two]);
    await as(who, 'delete', `/tasks/${task.id}/checklist/${one}`).expect(404);
    await as(who, 'patch', `/tasks/${task.id}/checklist/not-a-uuid`)
      .send({ done: true })
      .expect(400);
    await as(who, 'post', `/tasks/${task.id}/checklist`).send({ title: '' }).expect(400);
    // Archived: read-only.
    await as(who, 'post', `/tasks/${task.id}/archive`).expect(200);
    const archived = await as(who, 'post', `/tasks/${task.id}/checklist`)
      .send({ title: 'x' })
      .expect(409);
    expect(archived.body.error.code).toBe('TASK_ARCHIVED');
    await as(who, 'patch', `/tasks/${task.id}`).send({ title: 'Changed' }).expect(409);
    await as(who, 'post', `/tasks/${task.id}/restore`).expect(200);
    // Cap: 100 items.
    await db.taskChecklistItem.createMany({
      data: Array.from({ length: 98 }, (_, i) => ({
        taskId: task.id,
        userId: who.id,
        title: `i${i}`,
        position: 10 + i,
      })),
    });
    const capped = await as(who, 'post', `/tasks/${task.id}/checklist`)
      .send({ title: 'x' })
      .expect(409);
    expect(capped.body.error.details).toMatchObject({ reason: 'checklist_limit', limit: 100 });
  });

  it('tags: shared case-insensitively, rename, name taken, delete, per-user cap', async () => {
    const who = await signedUp('tags');
    const first = await createTask(who, { tags: ['Home'] });
    const second = await createTask(who, { tags: ['home', 'Garden'] });
    expect(second.tags.find((t) => t.name === 'Home')!.id).toBe(first.tags[0]!.id);
    const list = (await as(who, 'get', '/task-tags').expect(200)).body.data as TaskTag[];
    expect(list.map((t) => [t.name, t.taskCount])).toEqual([
      ['Garden', 1],
      ['Home', 2],
    ]);
    const home = list[1]!;
    const garden = list[0]!;
    const renamed = await as(who, 'patch', `/task-tags/${home.id}`)
      .send({ name: 'House' })
      .expect(200);
    expect(renamed.body).toMatchObject({ id: home.id, name: 'House', taskCount: 2 });
    const taken = await as(who, 'patch', `/task-tags/${garden.id}`)
      .send({ name: 'HOUSE' })
      .expect(409);
    expect(taken.body.error.code).toBe('TAG_NAME_TAKEN');
    await as(who, 'patch', `/task-tags/${home.id}`).send({ name: 'house' }).expect(200);
    expect((await as(who, 'get', `/tasks/${first.id}`).expect(200)).body.tags).toEqual([
      { id: home.id, name: 'house' },
    ]);
    await as(who, 'delete', `/task-tags/${home.id}`).expect(204);
    await as(who, 'delete', `/task-tags/${home.id}`).expect(404);
    const after = (await as(who, 'get', `/tasks/${first.id}`).expect(200)).body as Task;
    expect(after.tags).toEqual([]);
    expect(after.version).toBe(1);
    await as(who, 'patch', `/task-tags/${randomUUID()}`).send({ name: 'x' }).expect(404);
    await as(who, 'patch', `/task-tags/${garden.id}`).send({ name: '' }).expect(400);
    // Per-user cap: 500 tags.
    await db.taskTag.createMany({
      data: Array.from({ length: 499 }, (_, i) => ({
        userId: who.id,
        name: `t${i}`,
        nameKey: `t${i}`,
      })),
    });
    const capped = await as(who, 'post', '/tasks')
      .send({ title: 'x', tags: ['brand new'] })
      .expect(409);
    expect(capped.body.error.details).toMatchObject({ reason: 'tag_limit', limit: 500 });
    await as(who, 'post', '/tasks')
      .send({ title: 'x', tags: ['t1', 'garden'] })
      .expect(201);
  });

  it('archive, delete and purge: windows, version guards, concurrency', async () => {
    const who = await signedUp('lifecycle');
    const task = await createTask(who);
    await as(who, 'post', `/tasks/${task.id}/archive?expectedVersion=9`).expect(409);
    await as(who, 'post', `/tasks/${task.id}/archive?expectedVersion=1`).expect(200);
    expect(
      (await as(who, 'post', `/tasks/${task.id}/archive?expectedVersion=1`).expect(200)).body
        .version,
    ).toBe(2);
    await as(who, 'patch', `/tasks/${task.id}`).send({ title: 'Task' }).expect(200); // no-op
    const restored = await as(who, 'post', `/tasks/${task.id}/restore`).expect(200);
    expect(restored.body).toMatchObject({ archivedAt: null, version: 3 });
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        as(who, 'patch', `/tasks/${task.id}`).send({ title: `T${i}`, expectedVersion: 3 }),
      ),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(5);

    await as(who, 'delete', `/tasks/${task.id}?expectedVersion=1`).expect(409);
    await as(who, 'delete', `/tasks/${task.id}`).expect(204);
    await as(who, 'delete', `/tasks/${task.id}`).expect(204); // again: no-op
    await as(who, 'get', `/tasks/${task.id}`).expect(404);
    await as(who, 'patch', `/tasks/${task.id}`).send({ title: 'x' }).expect(404);
    await as(who, 'post', `/tasks/${task.id}/checklist`).send({ title: 'x' }).expect(404);
    const back = await as(who, 'post', `/tasks/${task.id}/undelete`).expect(200);
    expect(back.body.deletedAt).toBeNull();

    const child = await createTask(who, { parentId: task.id, title: 'Child' });
    await as(who, 'delete', `/tasks/${task.id}`).expect(204);
    await db.task.updateMany({
      where: { id: { in: [task.id, child.id] } },
      data: { deletedAt: new Date(Date.now() - 31 * DAY_MS) },
    });
    await as(who, 'post', `/tasks/${task.id}/undelete`).expect(404);
    expect(await titles(who, '?state=deleted')).toEqual([]);
    const recent = await createTask(who, { title: 'Recent' });
    await as(who, 'delete', `/tasks/${recent.id}`).expect(204);
    const purged = await new TaskPurgeService(db as unknown as PrismaService).purge(new Date(), 1);
    expect(purged).toBeGreaterThanOrEqual(1);
    expect(await db.task.count({ where: { id: { in: [task.id, child.id] } } })).toBe(0);
    expect(await db.task.count({ where: { id: recent.id } })).toBe(1);
  });

  it('deleting a category leaves its tasks uncategorised; malformed ids are 400 or 404', async () => {
    const who = await signedUp('category');
    const category = (
      await as(who, 'post', '/habit-categories').send({ name: 'Admin' }).expect(201)
    ).body as { id: string };
    const task = await createTask(who, { categoryId: category.id });
    await as(who, 'delete', `/habit-categories/${category.id}`).expect(204);
    expect((await as(who, 'get', `/tasks/${task.id}`).expect(200)).body).toMatchObject({
      categoryId: null,
      version: 1,
    });
    await as(who, 'get', '/tasks/not-a-uuid').expect(400);
    await as(who, 'get', `/tasks/${randomUUID()}`).expect(404);
    await as(who, 'post', '/tasks').send({ title: 'x', parentId: randomUUID() }).expect(404);
  });

  it('the database enforces the task rules too (CHECKs, composite keys)', async () => {
    const who = await signedUp('checks');
    const other = await signedUp('checks-other');
    const base = { userId: who.id, title: 'T' };
    await expect(db.task.create({ data: { ...base, title: '' } })).rejects.toThrow();
    await expect(db.task.create({ data: { ...base, status: 'completed' } })).rejects.toThrow();
    await expect(db.task.create({ data: { ...base, estimatedMinutes: 0 } })).rejects.toThrow();
    await expect(db.task.create({ data: { ...base, actualMinutes: -1 } })).rejects.toThrow();
    await expect(
      db.task.create({
        data: {
          ...base,
          startDate: new Date('2026-12-02T00:00:00.000Z'),
          dueDate: new Date('2026-12-01T00:00:00.000Z'),
        },
      }),
    ).rejects.toThrow();
    const mine = await db.task.create({ data: base });
    await expect(
      db.task.create({ data: { userId: other.id, title: 'x', parentId: mine.id } }),
    ).rejects.toThrow();
    await expect(
      db.taskChecklistItem.create({
        data: { taskId: mine.id, userId: other.id, title: 'x', position: 0 },
      }),
    ).rejects.toThrow();
    const tag = await db.taskTag.create({ data: { userId: other.id, name: 'x', nameKey: 'x' } });
    await expect(
      db.taskTagLink.create({ data: { taskId: mine.id, tagId: tag.id, userId: who.id } }),
    ).rejects.toThrow();
    await expect(
      db.taskTag.create({ data: { userId: other.id, name: 'X', nameKey: 'x' } }),
    ).rejects.toThrow();
  });

  it('the service refuses a conflicting write with a typed error', async () => {
    const who = await signedUp('service');
    const task = await createTask(who);
    const service = new TaskService(db as unknown as PrismaService);
    await expect(
      service.update(who.id, task.id, { title: 'New', expectedVersion: 5 }),
    ).rejects.toBeInstanceOf(TaskWriteError);
  });

  it('the export carries every task, item and tag; the account purge erases them', async () => {
    const who = await signedUp('export');
    const kept = await createTask(who, { title: 'Kept', tags: ['x'], checklist: [{ title: 'c' }] });
    const child = await createTask(who, { title: 'Child', parentId: kept.id });
    const gone = await createTask(who, { title: 'Gone' });
    await as(who, 'delete', `/tasks/${gone.id}`).expect(204);
    const registry = new UserDataExportRegistry();
    new TasksDataExportContributor(registry).onModuleInit();
    const file = await new UserDataExportService(
      db as unknown as PrismaService,
      registry,
    ).exportFor(who.id);
    const section = file.sections.tasks as {
      tasks: (Omit<Task, 'subtasks'> & { subtasks?: unknown })[];
      tags: { name: string }[];
    };
    expect(section.tasks).toHaveLength(3);
    expect(section.tasks.find((t) => t.id === kept.id)).toMatchObject({
      title: 'Kept',
      tags: [{ name: 'x' }],
      checklist: [{ title: 'c', done: false }],
    });
    expect(section.tasks.find((t) => t.id === kept.id)!.subtasks).toBeUndefined();
    expect(section.tasks.find((t) => t.id === child.id)!.parentId).toBe(kept.id);
    expect(section.tasks.find((t) => t.id === gone.id)!.deletedAt).not.toBeNull();
    expect(section.tags.map((t) => t.name)).toEqual(['x']);

    await db.user.update({
      where: { id: who.id },
      data: { deletedAt: new Date(Date.now() - 31 * DAY_MS) },
    });
    await new AccountPurgeService(db as unknown as PrismaService).purgeExpired();
    expect(await db.task.count({ where: { userId: who.id } })).toBe(0);
    expect(await db.taskTag.count({ where: { userId: who.id } })).toBe(0);
    expect(await db.taskChecklistItem.count({ where: { userId: who.id } })).toBe(0);
  });
});
