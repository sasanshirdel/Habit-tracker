import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import type { EntitlementErrorDetails, Goal, HabitDetail } from '@habit/shared-types';
import { habitTemplateById, habitTemplateCreateInput } from '@habit/shared-validation';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type { PlanCatalogService as PlanCatalogServiceType } from '../src/modules/billing/index.js';
import { assignPlan, endPlanAssignments } from './integration/plans.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P9-02, ADR-0075): entitlement enforcement on a real PostgreSQL + Redis —
// the free limits on every path that adds an active habit or goal, grandfathering of a user above
// a limit (nothing hidden, only adding refused), a pro assignment lifting the limits, parallel
// creates racing for the last slot, user isolation, the `ai.coach` gate and the AI monthly
// quotas read from the plan. The seeded free/pro plans are never changed; a plan without the AI
// coach is a throwaway plan key.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const FREE_HABITS = 10;
const FREE_GOALS = 3;

describe('entitlement enforcement (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let catalog: PlanCatalogServiceType;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `entitle.${label}.${Date.now()}.${++seq}@example.test`;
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

  const as = (who: Signed, method: 'get' | 'post' | 'patch' | 'delete', path: string) => {
    const req = http()[method](`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);
    if (method !== 'get') req.set('X-CSRF-Token', who.csrf);
    return req;
  };
  const postHabit = (who: Signed, name = 'Read') =>
    as(who, 'post', '/habits').send({ name, type: 'binary', schedule: { kind: 'daily' } });
  const createHabit = async (who: Signed, name = 'Read') =>
    ((await postHabit(who, name).expect(201)).body as HabitDetail).habit;
  const postGoal = (who: Signed, body: Record<string, unknown> = {}) =>
    as(who, 'post', '/goals').send({ title: 'Run', type: 'health', ...body });
  const createGoal = async (who: Signed, body: Record<string, unknown> = {}) =>
    (await postGoal(who, body).expect(201)).body as Goal;
  const activeHabits = async (who: Signed) =>
    db.habit.count({ where: { userId: who.id, archivedAt: null, deletedAt: null } });
  const habits = async (who: Signed, n: number) => {
    const out = [];
    for (let i = 0; i < n; i++) out.push(await createHabit(who, `H${i}`));
    return out;
  };
  function expectLimit(
    body: { error: { code: string; details: EntitlementErrorDetails } },
    key: string,
    limit: number,
    current: number,
  ) {
    expect(body.error.code).toBe('ENTITLEMENT_LIMIT');
    expect(body.error.details).toEqual({ key, limit, current });
  }

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}entitlements`;
    process.env.TRUST_PROXY = '1';
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const { PlanCatalogService } = await import('../src/modules/billing/index.js');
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
    catalog = app.get(PlanCatalogService);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
  });

  it('free: the 11th active habit is refused 403 ENTITLEMENT_LIMIT; archiving frees a slot; restore counts', async () => {
    const me = await signedUp('habits');
    const mine = await habits(me, FREE_HABITS);
    const refused = await postHabit(me).expect(403);
    expectLimit(refused.body, 'habits.active.max', FREE_HABITS, FREE_HABITS);
    expect(await activeHabits(me)).toBe(FREE_HABITS);

    await as(me, 'post', `/habits/${mine[0]!.id}/archive`).expect(200);
    const extra = await createHabit(me, 'Extra');
    expect(await activeHabits(me)).toBe(FREE_HABITS);
    // Restoring the archived habit would make 11 active.
    const restore = await as(me, 'post', `/habits/${mine[0]!.id}/restore`).expect(403);
    expectLimit(restore.body, 'habits.active.max', FREE_HABITS, FREE_HABITS);
    await as(me, 'post', `/habits/${extra.id}/archive`).expect(200);
    await as(me, 'post', `/habits/${mine[0]!.id}/restore`).expect(200);
  });

  it('free: a template batch that would pass the limit adds nothing (all or none)', async () => {
    const me = await signedUp('batch');
    await habits(me, FREE_HABITS - 2);
    const item = (id: string) => ({
      habit: habitTemplateCreateInput(habitTemplateById(id)!, 'en'),
      categoryName: null,
      templateId: id,
    });
    const res = await as(me, 'post', '/habits/from-templates')
      .send({
        operationId: randomUUID(),
        items: [item('health.drink-water'), item('fitness.walk'), item('mindfulness.meditate')],
      })
      .expect(403);
    expectLimit(res.body, 'habits.active.max', FREE_HABITS, FREE_HABITS);
    expect(await activeHabits(me)).toBe(FREE_HABITS - 2);
  });

  it('free: the 4th open goal is refused; completed goals do not count; reopening and restore count', async () => {
    const me = await signedUp('goals');
    const goals = [];
    for (let i = 0; i < FREE_GOALS; i++) goals.push(await createGoal(me, { title: `G${i}` }));
    const refused = await postGoal(me).expect(403);
    expectLimit(refused.body, 'goals.active.max', FREE_GOALS, FREE_GOALS);
    // A goal created as completed is not active.
    const done = await createGoal(me, { title: 'Done', status: 'completed' });
    const reopen = await as(me, 'patch', `/goals/${done.id}`)
      .send({ status: 'in_progress' })
      .expect(403);
    expectLimit(reopen.body, 'goals.active.max', FREE_GOALS, FREE_GOALS);
    // Completing one frees a slot; editing an active goal never checks the limit.
    await as(me, 'patch', `/goals/${goals[0]!.id}`).send({ status: 'completed' }).expect(200);
    await as(me, 'patch', `/goals/${goals[1]!.id}`).send({ title: 'Renamed' }).expect(200);
    await as(me, 'post', `/goals/${goals[2]!.id}/archive`).expect(200);
    await createGoal(me, { title: 'New' });
    await createGoal(me, { title: 'New 2' });
    const restore = await as(me, 'post', `/goals/${goals[2]!.id}/restore`).expect(403);
    expectLimit(restore.body, 'goals.active.max', FREE_GOALS, FREE_GOALS);
  });

  it('a pro assignment lifts the limits; when it ends the user is grandfathered: everything stays usable, only adding is refused', async () => {
    const me = await signedUp('grandfather');
    await assignPlan(db, me.id, 'pro');
    const mine = await habits(me, FREE_HABITS + 2);
    for (let i = 0; i < FREE_GOALS + 1; i++) await createGoal(me, { title: `G${i}` });
    const plan = (await as(me, 'get', '/account/plan').expect(200)).body;
    expect(plan.plan.key).toBe('pro');
    expect(plan.usage).toEqual({ activeHabits: FREE_HABITS + 2, activeGoals: FREE_GOALS + 1 });

    await endPlanAssignments(db, me.id);
    // Nothing is hidden or removed.
    const list = (await as(me, 'get', '/habits?limit=100').expect(200)).body.data as HabitDetail[];
    expect(list).toHaveLength(FREE_HABITS + 2);
    expect((await as(me, 'get', '/goals').expect(200)).body.data).toHaveLength(FREE_GOALS + 1);
    // Read, edit, check in, archive and delete keep working above the limit.
    await as(me, 'get', `/habits/${mine[0]!.id}`).expect(200);
    await as(me, 'patch', `/habits/${mine[0]!.id}`).send({ name: 'Renamed' }).expect(200);
    await as(me, 'post', `/habits/${mine[1]!.id}/archive`).expect(200);
    await as(me, 'delete', `/habits/${mine[2]!.id}`).expect(204);
    // Still 10 active: adding is refused (with the live count), undelete never is.
    const refused = await postHabit(me).expect(403);
    expectLimit(refused.body, 'habits.active.max', FREE_HABITS, FREE_HABITS);
    await as(me, 'post', `/habits/${mine[2]!.id}/undelete`).expect(200);
    expect(await activeHabits(me)).toBe(FREE_HABITS + 1);
    const goal = await postGoal(me).expect(403);
    expectLimit(goal.body, 'goals.active.max', FREE_GOALS, FREE_GOALS + 1);

    // A new pro assignment lifts it again.
    await assignPlan(db, me.id, 'pro');
    await createHabit(me, 'Back on pro');
  });

  it('parallel creates never pass the last slot', async () => {
    const me = await signedUp('race');
    await habits(me, FREE_HABITS - 1);
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => postHabit(me, `Race ${i}`)),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    const refused = results.filter((r) => r.status === 403);
    expect(refused).toHaveLength(5);
    for (const r of refused) expectLimit(r.body, 'habits.active.max', FREE_HABITS, FREE_HABITS);
    expect(await activeHabits(me)).toBe(FREE_HABITS);

    for (let i = 0; i < FREE_GOALS - 1; i++) await createGoal(me, { title: `G${i}` });
    const goals = await Promise.all(Array.from({ length: 5 }, () => postGoal(me)));
    expect(goals.map((r) => r.status).sort()).toEqual([201, 403, 403, 403, 403]);
  });

  it('limits are per user: one user at the limit does not affect another', async () => {
    const full = await signedUp('full');
    const other = await signedUp('other');
    await habits(full, FREE_HABITS);
    await postHabit(full).expect(403);
    await createHabit(other);
    const otherPlan = (await as(other, 'get', '/account/plan').expect(200)).body;
    expect(otherPlan.usage.activeHabits).toBe(1);
  });

  it('a plan without the AI coach is refused 403 ENTITLEMENT_REQUIRED on the routes that call the AI', async () => {
    const free = await signedUp('ai-free');
    const off = await signedUp('ai-off');
    const key = `t_noai_${Date.now().toString(36)}`;
    await db.plan.create({ data: { key, names: { en: key, fa: key }, sortOrder: 95 } });
    const v1 = await catalog.createDraftVersion(key, {
      entitlements: { 'ai.coach': false, 'habits.active.max': 10, 'goals.active.max': 3 },
      prices: [],
    });
    await catalog.publishVersion(v1.id);
    await assignPlan(db, off.id, key);
    const goal = await createGoal(off);
    const routes = [
      ['/ai/planning/week', {}],
      [`/ai/goals/${goal.id}/breakdown`, {}],
      [`/ai/conversations/${randomUUID()}/messages`, { content: 'hi', requestId: randomUUID() }],
    ] as const;
    for (const [path, body] of routes) {
      const res = await as(off, 'post', path).send(body).expect(403);
      expect(res.body.error).toMatchObject({
        code: 'ENTITLEMENT_REQUIRED',
        details: { key: 'ai.coach', limit: null, current: null },
      });
    }
    // Reading stays open; the free plan includes the coach (refused only for not opting in).
    await as(off, 'get', '/ai/conversations').expect(200);
    const freeRes = await as(free, 'post', '/ai/planning/week').send({});
    expect(freeRes.body.error?.code).not.toBe('ENTITLEMENT_REQUIRED');
  });

  it('AI monthly quotas come from the plan: free = the ADR-0062 values, pro = the pro values', async () => {
    const free = await signedUp('quota-free');
    const pro = await signedUp('quota-pro');
    await assignPlan(db, pro.id, 'pro');
    const month = async (who: Signed) =>
      (await as(who, 'get', '/ai/usage').expect(200)).body.month as {
        requests: { limit: number };
        tokens: { limit: number };
      };
    expect(await month(free)).toMatchObject({
      requests: { limit: 1_000 },
      tokens: { limit: 1_000_000 },
    });
    expect(await month(pro)).toMatchObject({
      requests: { limit: 5_000 },
      tokens: { limit: 5_000_000 },
    });
  });
});
