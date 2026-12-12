import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { Goal, GoalLinks, HabitDetail, Task } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { UserDataExportRegistry, UserDataExportService } from '../src/data-export/index.js';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { GoalPurgeService } from '../src/modules/goals/index.js';
import { HabitsDataExportContributor } from '../src/modules/habits/index.js';
import { AccountPurgeService } from '../src/modules/identity/index.js';
import { TasksDataExportContributor } from '../src/modules/tasks/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P4-03, ADR-0042): links from habits and tasks to goals through the whole
// app on a real PostgreSQL + Redis — session and CSRF, owner scoping (another user's goal, habit or
// task answers 404 and is never linked or changed), links visible both ways, archived goals refuse
// new links (GOAL_ARCHIVED), deleted goals hide theirs until undeleted, the purge and account
// deletion clear only goal_id, subtasks carry no goal, filters, export and concurrency.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const ZONE = 'Asia/Tehran';
const DAY_MS = 86_400_000;

type Method = 'get' | 'post' | 'patch' | 'delete';

describe('goal ↔ habit ↔ task links (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `goallinks.${label}.${Date.now()}.${++seq}@example.test`;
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
  const createGoal = async (who: Signed, title = 'Run a marathon') =>
    (await as(who, 'post', '/goals').send({ title, type: 'health' }).expect(201)).body as Goal;
  const createHabit = async (who: Signed, body: Record<string, unknown> = {}) =>
    (
      await as(who, 'post', '/habits')
        .send({ name: 'Run', type: 'binary', schedule: { kind: 'daily' }, ...body })
        .expect(201)
    ).body as HabitDetail;
  const createTask = async (who: Signed, body: Record<string, unknown> = {}) =>
    (
      await as(who, 'post', '/tasks')
        .send({ title: 'Buy shoes', ...body })
        .expect(201)
    ).body as Task;
  const links = async (who: Signed, goalId: string) =>
    (await as(who, 'get', `/goals/${goalId}/links`).expect(200)).body as GoalLinks;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}goallinks`;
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

  it('the links route needs a session; linking writes need the CSRF token', async () => {
    const who = await signedUp('guard');
    const goal = await createGoal(who);
    const habit = await createHabit(who);
    const task = await createTask(who);
    const anonymous = await http().get(`/api/v1/goals/${goal.id}/links`).set('Origin', ORIGIN);
    expect(anonymous.status).toBe(401);
    expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');
    for (const path of [`/habits/${habit.habit.id}`, `/tasks/${task.id}`]) {
      const res = await as(who, 'patch', path, { csrf: false }).send({ goalId: goal.id });
      expect(res.status, path).toBe(403);
      expect(res.body.error.code).toBe('CSRF_FAILED');
    }
    expect((await links(who, goal.id)).habits).toEqual([]);
  });

  it('links are visible both ways: on the habit, on the task and on the goal page', async () => {
    const who = await signedUp('both');
    const goal = await createGoal(who);
    const habit = await createHabit(who, { goalId: goal.id });
    expect(habit.habit.goalId).toBe(goal.id);
    expect(habit.goal).toEqual({
      id: goal.id,
      title: 'Run a marathon',
      status: 'not_started',
      state: 'active',
    });
    const later = await createHabit(who, { name: 'Stretch' });
    expect(later.goal).toBeNull();
    const linked = (
      await as(who, 'patch', `/habits/${later.habit.id}`)
        .send({ goalId: goal.id.toUpperCase(), expectedVersion: later.habit.version })
        .expect(200)
    ).body as HabitDetail;
    expect([linked.habit.goalId, linked.habit.version]).toEqual([goal.id, 2]);
    // Linking the same goal again changes nothing (no version bump, no conflict).
    const same = (
      await as(who, 'patch', `/habits/${later.habit.id}`)
        .send({ goalId: goal.id, expectedVersion: 1 })
        .expect(200)
    ).body as HabitDetail;
    expect(same.habit.version).toBe(2);

    const task = await createTask(who, { goalId: goal.id, dueDate: '2030-01-10' });
    expect(task.goal).toMatchObject({ id: goal.id, state: 'active' });
    const other = await createTask(who, { title: 'Register', dueDate: '2030-01-02' });
    await as(who, 'patch', `/tasks/${other.id}`)
      .send({ goalId: goal.id, status: 'completed' })
      .expect(200);
    await createTask(who, { title: 'Sub', parentId: task.id });
    await createTask(who, { title: 'Dropped', goalId: goal.id, status: 'cancelled' });

    const view = await links(who, goal.id);
    expect(view.habits.map((h) => h.name)).toEqual(['Run', 'Stretch']);
    expect(view.tasks.map((t) => [t.title, t.status])).toEqual([
      ['Register', 'completed'],
      ['Buy shoes', 'todo'],
      ['Dropped', 'cancelled'],
    ]);
    expect(view.tasks[1]!.subtasks).toEqual({ total: 1, completed: 0 });
    expect(view.taskCounts).toEqual({ total: 2, completed: 1 });
    expect(view.truncated).toBe(false);

    // Filters on the habit and task lists.
    const byGoal = await as(who, 'get', `/habits?goalId=${goal.id}`).expect(200);
    expect(byGoal.body.data.map((d: HabitDetail) => d.habit.name)).toEqual(['Run', 'Stretch']);
    const none = await as(who, 'get', '/habits?goalId=none').expect(200);
    expect(none.body.data).toEqual([]);
    const tasksByGoal = await as(who, 'get', `/tasks?goalId=${goal.id}&sort=due_date`).expect(200);
    expect(tasksByGoal.body.data.map((t: Task) => t.title)).toEqual([
      'Register',
      'Buy shoes',
      'Dropped',
    ]);
    const unlinked = await as(who, 'get', '/tasks?goalId=none').expect(200);
    expect(unlinked.body.data.map((t: Task) => t.title)).toEqual(['Sub']);

    // Unlinking.
    const off = (
      await as(who, 'patch', `/habits/${habit.habit.id}`).send({ goalId: null }).expect(200)
    ).body as HabitDetail;
    expect([off.habit.goalId, off.goal]).toEqual([null, null]);
    await as(who, 'patch', `/tasks/${task.id}`).send({ goalId: null }).expect(200);
    const after = await links(who, goal.id);
    expect(after.habits.map((h) => h.name)).toEqual(['Stretch']);
    expect(after.taskCounts).toEqual({ total: 1, completed: 1 });
  });

  it('another user’s goal, habit or task answers 404 and is never linked or changed', async () => {
    const owner = await signedUp('owner');
    const stranger = await signedUp('stranger');
    const goal = await createGoal(owner);
    const habit = await createHabit(owner, { goalId: goal.id });
    const task = await createTask(owner, { goalId: goal.id });
    const theirGoal = await createGoal(stranger, 'Theirs');
    const theirHabit = await createHabit(stranger);
    const theirTask = await createTask(stranger);

    // Reading another user's goal links is a 404 exactly like a missing goal.
    const cross = await as(stranger, 'get', `/goals/${goal.id}/links`).expect(404);
    const missing = await as(stranger, 'get', `/goals/${randomUUID()}/links`).expect(404);
    expect(cross.body.error.code).toBe('NOT_FOUND');
    expect(cross.body.error.message).toBe(missing.body.error.message);
    await as(stranger, 'get', '/goals/not-a-uuid/links').expect(400);

    // Linking one's own habit or task to someone else's goal: 404 like a missing goal.
    for (const [path, body] of [
      ['/habits', { name: 'H', type: 'binary', schedule: { kind: 'daily' }, goalId: goal.id }],
      ['/tasks', { title: 'T', goalId: goal.id }],
    ] as const) {
      const res = await as(stranger, 'post', path).send(body).expect(404);
      expect(res.body.error.message).toBe('Goal not found.');
    }
    await as(stranger, 'patch', `/habits/${theirHabit.habit.id}`)
      .send({ goalId: goal.id })
      .expect(404);
    await as(stranger, 'patch', `/tasks/${theirTask.id}`).send({ goalId: goal.id }).expect(404);
    // Another user's habit or task cannot be pointed at one's own goal.
    await as(stranger, 'patch', `/habits/${habit.habit.id}`)
      .send({ goalId: theirGoal.id })
      .expect(404);
    await as(stranger, 'patch', `/tasks/${task.id}`).send({ goalId: theirGoal.id }).expect(404);
    await as(stranger, 'patch', `/habits/${habit.habit.id}`).send({ goalId: null }).expect(404);
    await as(stranger, 'patch', `/tasks/${task.id}`).send({ goalId: null }).expect(404);

    expect((await db.habit.findUniqueOrThrow({ where: { id: habit.habit.id } })).goalId).toBe(
      goal.id,
    );
    expect((await db.task.findUniqueOrThrow({ where: { id: task.id } })).goalId).toBe(goal.id);
    expect(await db.habit.count({ where: { userId: stranger.id, goalId: { not: null } } })).toBe(0);
    expect(await db.task.count({ where: { userId: stranger.id, goalId: { not: null } } })).toBe(0);
    expect((await links(stranger, theirGoal.id)).habits).toEqual([]);

    // The composite foreign key refuses a cross-user link even past the application.
    await expect(
      db.habit.update({ where: { id: theirHabit.habit.id }, data: { goalId: goal.id } }),
    ).rejects.toThrow();
    await expect(
      db.task.update({ where: { id: theirTask.id }, data: { goalId: goal.id } }),
    ).rejects.toThrow();
  });

  it('subtasks count through their parent and cannot carry a goal', async () => {
    const who = await signedUp('subtask');
    const goal = await createGoal(who);
    const parent = await createTask(who, { goalId: goal.id });
    const sub = await createTask(who, { title: 'Sub', parentId: parent.id });
    const create = await as(who, 'post', '/tasks')
      .send({ title: 'S2', parentId: parent.id, goalId: goal.id })
      .expect(400);
    expect(create.body.error.details.issues[0].field).toBe('body.goalId');
    const edit = await as(who, 'patch', `/tasks/${sub.id}`).send({ goalId: goal.id }).expect(400);
    expect(edit.body.error.details.issues[0].field).toBe('body.goalId');
    await expect(
      db.task.update({ where: { id: sub.id }, data: { goalId: goal.id } }),
    ).rejects.toThrow();
    const view = await links(who, goal.id);
    expect(view.tasks.map((t) => t.id)).toEqual([parent.id]);
    expect(view.tasks[0]!.subtasks).toEqual({ total: 1, completed: 0 });
  });

  it('archived goals keep their links but take no new ones (GOAL_ARCHIVED)', async () => {
    const who = await signedUp('archived');
    const goal = await createGoal(who);
    const habit = await createHabit(who, { goalId: goal.id });
    const task = await createTask(who, { goalId: goal.id });
    await as(who, 'post', `/goals/${goal.id}/archive`).expect(200);

    const read = (await as(who, 'get', `/habits/${habit.habit.id}`).expect(200)).body;
    expect(read.goal.state).toBe('archived');
    expect((await as(who, 'get', `/tasks/${task.id}`).expect(200)).body.goal.state).toBe(
      'archived',
    );
    expect((await links(who, goal.id)).habits).toHaveLength(1);

    const newHabit = await as(who, 'post', '/habits')
      .send({ name: 'H', type: 'binary', schedule: { kind: 'daily' }, goalId: goal.id })
      .expect(409);
    expect(newHabit.body.error.code).toBe('GOAL_ARCHIVED');
    const other = await createTask(who, { title: 'Other' });
    const linkTask = await as(who, 'patch', `/tasks/${other.id}`)
      .send({ goalId: goal.id })
      .expect(409);
    expect(linkTask.body.error.code).toBe('GOAL_ARCHIVED');
    // Keeping the existing link is no change; unlinking is allowed while archived.
    await as(who, 'patch', `/habits/${habit.habit.id}`)
      .send({ goalId: goal.id, expectedVersion: 1 })
      .expect(200);
    await as(who, 'patch', `/tasks/${task.id}`).send({ goalId: null }).expect(200);
    await as(who, 'post', `/goals/${goal.id}/restore`).expect(200);
    await as(who, 'patch', `/tasks/${task.id}`).send({ goalId: goal.id }).expect(200);
  });

  it('archived and deleted habits/tasks; deleted goals; the purge clears only goal_id', async () => {
    const who = await signedUp('delete');
    const goal = await createGoal(who);
    const habit = await createHabit(who, { goalId: goal.id });
    const kept = await createHabit(who, { name: 'Kept', goalId: goal.id });
    const task = await createTask(who, { goalId: goal.id });

    // An archived habit is listed after the active ones; a deleted one disappears until undeleted.
    await as(who, 'post', `/habits/${kept.habit.id}/archive`).expect(200);
    await as(who, 'delete', `/habits/${habit.habit.id}`).expect(204);
    let view = await links(who, goal.id);
    expect(view.habits.map((h) => [h.name, h.archivedAt !== null])).toEqual([['Kept', true]]);
    await as(who, 'post', `/habits/${habit.habit.id}/undelete`).expect(200);
    await as(who, 'post', `/tasks/${task.id}/archive`).expect(200);
    view = await links(who, goal.id);
    expect(view.habits.map((h) => h.name)).toEqual(['Run', 'Kept']);
    expect(view.taskCounts).toEqual({ total: 0, completed: 0 });
    await as(who, 'post', `/tasks/${task.id}/restore`).expect(200);

    // A soft-deleted goal: its page is gone, the links stay (shown as deleted) and new ones 404.
    await as(who, 'delete', `/goals/${goal.id}`).expect(204);
    await as(who, 'get', `/goals/${goal.id}/links`).expect(404);
    const read = (await as(who, 'get', `/habits/${habit.habit.id}`).expect(200)).body;
    expect(read.goal).toMatchObject({ id: goal.id, state: 'deleted' });
    await as(who, 'post', '/tasks').send({ title: 'New', goalId: goal.id }).expect(404);
    await as(who, 'post', `/goals/${goal.id}/undelete`).expect(200);
    expect((await links(who, goal.id)).habits).toHaveLength(2);

    // The purge erases the goal; habits and tasks stay, unlinked.
    await as(who, 'delete', `/goals/${goal.id}`).expect(204);
    await db.goal.update({
      where: { id: goal.id },
      data: { deletedAt: new Date(Date.now() - 31 * DAY_MS) },
    });
    await new GoalPurgeService(db as unknown as PrismaService).purge();
    expect(await db.goal.count({ where: { id: goal.id } })).toBe(0);
    const habits = await db.habit.findMany({ where: { userId: who.id } });
    expect(habits.map((h) => [h.goalId, h.userId])).toEqual([
      [null, who.id],
      [null, who.id],
    ]);
    const after = (await as(who, 'get', `/tasks/${task.id}`).expect(200)).body as Task;
    expect([after.goalId, after.goal]).toEqual([null, null]);
  });

  it('concurrent archive and link never leave a new link on an archived goal', async () => {
    const who = await signedUp('race');
    const goal = await createGoal(who);
    const tasks = await Promise.all(
      Array.from({ length: 6 }, (_, i) => createTask(who, { title: `T${i}` })),
    );
    const results = await Promise.all([
      ...tasks.map((t) => as(who, 'patch', `/tasks/${t.id}`).send({ goalId: goal.id })),
      as(who, 'post', `/goals/${goal.id}/archive`),
    ]);
    const archive = results.pop()!;
    expect(archive.status).toBe(200);
    // Each link either committed before the archive (the share lock makes the archive wait) or
    // was refused after it; none is lost and none is half-written.
    const ok = results.filter((r) => r.status === 200).length;
    for (const res of results) {
      if (res.status !== 200) {
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('GOAL_ARCHIVED');
      }
    }
    expect(await db.task.count({ where: { goalId: goal.id } })).toBe(ok);
  });

  it('the export carries goalId on habits and tasks; the account purge erases everything', async () => {
    const who = await signedUp('export');
    const goal = await createGoal(who);
    const habit = await createHabit(who, { goalId: goal.id });
    const task = await createTask(who, { goalId: goal.id });
    const registry = new UserDataExportRegistry();
    new HabitsDataExportContributor(registry).onModuleInit();
    new TasksDataExportContributor(registry).onModuleInit();
    const file = await new UserDataExportService(
      db as unknown as PrismaService,
      registry,
    ).exportFor(who.id);
    const habits = (file.sections.habits as { habits: { id: string; goalId: string | null }[] })
      .habits;
    const tasks = (file.sections.tasks as { tasks: Record<string, unknown>[] }).tasks;
    expect(habits.find((h) => h.id === habit.habit.id)?.goalId).toBe(goal.id);
    const exported = tasks.find((t) => t.id === task.id)!;
    expect(exported.goalId).toBe(goal.id);
    expect(exported).not.toHaveProperty('goal');

    await db.user.update({
      where: { id: who.id },
      data: { deletedAt: new Date(Date.now() - 31 * DAY_MS) },
    });
    await new AccountPurgeService(db as unknown as PrismaService).purgeExpired();
    expect(await db.habit.count({ where: { userId: who.id } })).toBe(0);
    expect(await db.task.count({ where: { userId: who.id } })).toBe(0);
    expect(await db.goal.count({ where: { userId: who.id } })).toBe(0);
  });
});
