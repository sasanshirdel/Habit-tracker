import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { addDays, localDateAt } from '@habit/habit-engine';
import type { Goal, GoalProgress } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { UserDataExportRegistry, UserDataExportService } from '../src/data-export/index.js';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { GoalPurgeService, GoalsDataExportContributor } from '../src/modules/goals/index.js';
import { AccountPurgeService } from '../src/modules/identity/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P4-02, ADR-0041): goal milestones and the append-only progress history
// through the whole app on a real PostgreSQL + Redis — session, CSRF, owner scoping (a cross-user
// 404 for every route), archived goals read-only, deleted goals hiding their children, milestone
// order and caps, corrections and voids, the append-only trigger, the export and the purges.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const ZONE = 'Asia/Tehran';
const DAY_MS = 86_400_000;

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('goal milestones and progress API (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());
  const today = () => localDateAt(new Date(), ZONE);

  async function signedUp(label: string) {
    const email = `goalprogress.${label}.${Date.now()}.${++seq}@example.test`;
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
  const createGoal = async (who: Signed, body: Record<string, unknown> = {}) =>
    (
      await as(who, 'post', '/goals')
        .send({ title: 'Run 100 km', type: 'numeric', targetValue: 100, targetUnit: 'km', ...body })
        .expect(201)
    ).body as Goal;
  const addMilestone = async (who: Signed, goalId: string, body: Record<string, unknown>) =>
    (await as(who, 'post', `/goals/${goalId}/milestones`).send(body).expect(201))
      .body as GoalProgress;
  const record = async (who: Signed, goalId: string, body: Record<string, unknown>) =>
    (
      await as(who, 'post', `/goals/${goalId}/progress-entries`)
        .send({ kind: 'record', ...body })
        .expect(201)
    ).body as GoalProgress;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}goalprogress`;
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
    const view = await addMilestone(who, goal.id, { title: 'First 10 km' });
    const mid = view.milestones[0]!.id;
    const routes: [Method, string][] = [
      ['get', `/goals/${goal.id}/progress`],
      ['post', `/goals/${goal.id}/progress-entries`],
      ['post', `/goals/${goal.id}/milestones`],
      ['put', `/goals/${goal.id}/milestones/order`],
      ['patch', `/goals/${goal.id}/milestones/${mid}`],
      ['delete', `/goals/${goal.id}/milestones/${mid}`],
    ];
    for (const [method, path] of routes) {
      const anonymous = await http()[method](`/api/v1${path}`).set('Origin', ORIGIN).send({});
      expect(anonymous.status, `${method} ${path}`).toBe(401);
      if (method !== 'get') {
        const res = await as(who, method, path, { csrf: false }).send({});
        expect(res.status, `${method} ${path} without CSRF`).toBe(403);
        expect(res.body.error.code).toBe('CSRF_FAILED');
      }
    }
  });

  it('another user’s goal answers 404 on every route and is never changed', async () => {
    const alice = await signedUp('alice');
    const mallory = await signedUp('mallory');
    const goal = await createGoal(alice);
    const view = await addMilestone(alice, goal.id, { title: 'Private step' });
    const after = await record(alice, goal.id, { amount: 5 });
    const mid = view.milestones[0]!.id;
    const entryId = after.entries[0]!.id;
    const attempts: [Method, string, Record<string, unknown>?][] = [
      ['get', `/goals/${goal.id}/progress`],
      ['post', `/goals/${goal.id}/progress-entries`, { kind: 'record', amount: 1 }],
      ['post', `/goals/${goal.id}/progress-entries`, { kind: 'void', replacesId: entryId }],
      ['post', `/goals/${goal.id}/milestones`, { title: 'Hijack' }],
      ['put', `/goals/${goal.id}/milestones/order`, { milestoneIds: [mid] }],
      ['patch', `/goals/${goal.id}/milestones/${mid}`, { done: true }],
      ['delete', `/goals/${goal.id}/milestones/${mid}`],
    ];
    for (const [method, path, body] of attempts) {
      const res = await as(mallory, method, path).send(body ?? {});
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    }
    // Mallory's own goal cannot reach Alice's milestone or entry either.
    const own = await createGoal(mallory);
    await as(mallory, 'patch', `/goals/${own.id}/milestones/${mid}`)
      .send({ done: true })
      .expect(404);
    await as(mallory, 'post', `/goals/${own.id}/progress-entries`)
      .send({ kind: 'void', replacesId: entryId })
      .expect(404);
    const unchanged = (await as(alice, 'get', `/goals/${goal.id}/progress`).expect(200))
      .body as GoalProgress;
    expect(unchanged.milestones).toHaveLength(1);
    expect(unchanged.milestones[0]).toMatchObject({ title: 'Private step', done: false });
    expect(unchanged.entries).toHaveLength(1);
    expect(unchanged.summary.current).toBe(5);
    expect(unchanged.goalVersion).toBe(3);
  });

  it('milestones: add, edit, tick off, reorder, delete; capped at 50; order must match', async () => {
    const who = await signedUp('milestones');
    const goal = await createGoal(who);
    await addMilestone(who, goal.id, {
      title: 'Ten',
      targetAmount: 10,
      targetDate: today(),
      description: '  First stretch  ',
    });
    await addMilestone(who, goal.id, { title: 'Fifty', targetAmount: 50 });
    let view = await addMilestone(who, goal.id, { title: 'Party' });
    expect(view.milestones.map((m) => [m.title, m.position])).toEqual([
      ['Ten', 0],
      ['Fifty', 1],
      ['Party', 2],
    ]);
    expect(view.milestones[0]).toMatchObject({
      description: 'First stretch',
      targetDate: today(),
      amountReached: false,
      done: false,
      completedAt: null,
    });
    expect(view.milestones[2]!.amountReached).toBeNull();
    const [ten, fifty, party] = view.milestones.map((m) => m.id);

    view = (
      await as(who, 'patch', `/goals/${goal.id}/milestones/${ten}`).send({ done: true }).expect(200)
    ).body;
    expect(view.milestones[0]!.done).toBe(true);
    expect(view.milestones[0]!.completedAt).not.toBeNull();
    expect(view.summary).toMatchObject({ milestonesDone: 1, milestonesTotal: 3 });
    // A no-op edit never conflicts, even with a stale version.
    const noop = await as(who, 'patch', `/goals/${goal.id}/milestones/${ten}`)
      .send({ done: true, expectedVersion: 1 })
      .expect(200);
    expect(noop.body.goalVersion).toBe(view.goalVersion);
    const stale = await as(who, 'patch', `/goals/${goal.id}/milestones/${ten}`)
      .send({ title: 'Ten km', expectedVersion: 1 })
      .expect(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: view.goalVersion },
    });
    view = (
      await as(who, 'patch', `/goals/${goal.id}/milestones/${ten}`)
        .send({ title: 'Ten km', targetDate: null, done: false, expectedVersion: view.goalVersion })
        .expect(200)
    ).body;
    expect(view.milestones[0]).toMatchObject({ title: 'Ten km', targetDate: null, done: false });
    expect(view.milestones[0]!.completedAt).toBeNull();

    // Reorder by sending the full list.
    view = (
      await as(who, 'put', `/goals/${goal.id}/milestones/order`)
        .send({ milestoneIds: [party, ten, fifty] })
        .expect(200)
    ).body;
    expect(view.milestones.map((m) => m.title)).toEqual(['Party', 'Ten km', 'Fifty']);
    const partial = await as(who, 'put', `/goals/${goal.id}/milestones/order`)
      .send({ milestoneIds: [party, ten] })
      .expect(409);
    expect(partial.body.error.code).toBe('ORDER_MISMATCH');
    await as(who, 'put', `/goals/${goal.id}/milestones/order`)
      .send({ milestoneIds: [party, party, ten] })
      .expect(400);

    // Delete closes the gap in positions.
    view = (await as(who, 'delete', `/goals/${goal.id}/milestones/${ten}`).expect(200)).body;
    expect(view.milestones.map((m) => [m.title, m.position])).toEqual([
      ['Party', 0],
      ['Fifty', 1],
    ]);
    await as(who, 'delete', `/goals/${goal.id}/milestones/${ten}`).expect(404);
    await as(who, 'patch', `/goals/${goal.id}/milestones/not-a-uuid`)
      .send({ done: true })
      .expect(400);

    // Validation and the cap.
    await as(who, 'post', `/goals/${goal.id}/milestones`).send({ title: '' }).expect(400);
    await as(who, 'post', `/goals/${goal.id}/milestones`)
      .send({ title: 'Neg', targetAmount: -1 })
      .expect(400);
    await db.goalMilestone.createMany({
      data: Array.from({ length: 48 }, (_, i) => ({
        goalId: goal.id,
        userId: who.id,
        title: `Bulk ${i}`,
        position: i + 2,
      })),
    });
    const capped = await as(who, 'post', `/goals/${goal.id}/milestones`)
      .send({ title: 'One too many' })
      .expect(409);
    expect(capped.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'milestone_limit', limit: 50 },
    });
  });

  it('progress: records, corrections and voids are appended; the summary and series follow', async () => {
    const who = await signedUp('progress');
    const goal = await createGoal(who);
    const yesterday = addDays(today(), -1);
    let view = await record(who, goal.id, { amount: 12.5, date: yesterday, note: 'Long run' });
    expect(view.summary).toMatchObject({
      measure: 'amount',
      current: 12.5,
      target: 100,
      unit: 'km',
      percent: 12,
      reached: false,
    });
    view = await record(who, goal.id, { amount: 7.5 });
    expect(view.entries[0]).toMatchObject({ kind: 'record', amount: 7.5, date: today() });
    expect(view.series).toEqual([
      { date: yesterday, total: 12.5 },
      { date: today(), total: 20 },
    ]);
    const firstId = view.entries[1]!.id;

    // A correction replaces the first entry; it keeps its date unless one is given.
    view = (
      await as(who, 'post', `/goals/${goal.id}/progress-entries`)
        .send({ kind: 'correction', replacesId: firstId, amount: 10, note: 'Watch was off' })
        .expect(201)
    ).body;
    expect(view.summary.current).toBe(17.5);
    expect(view.entries).toHaveLength(3);
    const corrected = view.entries.find((e) => e.id === firstId)!;
    const correction = view.entries[0]!;
    expect(corrected).toMatchObject({ counts: false, replacedById: correction.id, amount: 12.5 });
    expect(correction).toMatchObject({
      kind: 'correction',
      replacesId: firstId,
      date: yesterday,
      counts: true,
    });

    // The replaced entry cannot be replaced again; the correction can.
    const again = await as(who, 'post', `/goals/${goal.id}/progress-entries`)
      .send({ kind: 'void', replacesId: firstId })
      .expect(409);
    expect(again.body.error).toMatchObject({
      code: 'PROGRESS_ENTRY_REPLACED',
      details: { replacedById: correction.id },
    });
    view = (
      await as(who, 'post', `/goals/${goal.id}/progress-entries`)
        .send({ kind: 'void', replacesId: correction.id })
        .expect(201)
    ).body;
    expect(view.summary.current).toBe(7.5);
    expect(view.entries[0]).toMatchObject({ kind: 'void', amount: null, date: yesterday });
    const voidRes = await as(who, 'post', `/goals/${goal.id}/progress-entries`)
      .send({ kind: 'correction', replacesId: view.entries[0]!.id, amount: 3 })
      .expect(409);
    expect(voidRes.body.error.code).toBe('PROGRESS_ENTRY_REPLACED');
    expect(view.series).toEqual([{ date: today(), total: 7.5 }]);

    // Setbacks, overshoot and the clamp.
    view = await record(who, goal.id, { amount: -2.5 });
    expect(view.summary.current).toBe(5);
    view = await record(who, goal.id, { amount: 200 });
    expect(view.summary).toMatchObject({ current: 205, percent: 100, reached: true });

    // Refusals: future date, zero, too many decimals, unknown entry, stale version.
    const future = await as(who, 'post', `/goals/${goal.id}/progress-entries`)
      .send({ kind: 'record', amount: 1, date: addDays(today(), 1) })
      .expect(422);
    expect(future.body.error.code).toBe('DATE_IN_FUTURE');
    await as(who, 'post', `/goals/${goal.id}/progress-entries`)
      .send({ kind: 'record', amount: 0 })
      .expect(400);
    await as(who, 'post', `/goals/${goal.id}/progress-entries`)
      .send({ kind: 'record', amount: 1.2345 })
      .expect(400);
    await as(who, 'post', `/goals/${goal.id}/progress-entries`)
      .send({ kind: 'void', replacesId: '0190a0a0-0000-7000-8000-000000000001' })
      .expect(404);
    const conflict = await as(who, 'post', `/goals/${goal.id}/progress-entries`)
      .send({ kind: 'record', amount: 1, expectedVersion: 1 })
      .expect(409);
    expect(conflict.body.error.code).toBe('VERSION_CONFLICT');

    // A goal without a target amount is not measurable by entries; milestones measure it.
    const outcome = await createGoal(who, { type: 'outcome', targetValue: null, targetUnit: null });
    const refused = await as(who, 'post', `/goals/${outcome.id}/progress-entries`)
      .send({ kind: 'record', amount: 1 })
      .expect(409);
    expect(refused.body.error.code).toBe('GOAL_NOT_MEASURABLE');
    await addMilestone(who, outcome.id, { title: 'Draft' });
    let ov = await addMilestone(who, outcome.id, { title: 'Publish' });
    ov = (
      await as(who, 'patch', `/goals/${outcome.id}/milestones/${ov.milestones[0]!.id}`)
        .send({ done: true })
        .expect(200)
    ).body;
    expect(ov.summary).toMatchObject({ measure: 'milestones', percent: 50, current: null });
    expect(ov.series).toEqual([]);
  });

  it('history is append-only in the database: no UPDATE, no direct DELETE', async () => {
    const who = await signedUp('appendonly');
    const goal = await createGoal(who);
    const view = await record(who, goal.id, { amount: 4 });
    const id = view.entries[0]!.id;
    await expect(
      db.goalProgressEntry.update({ where: { id }, data: { note: 'rewritten' } }),
    ).rejects.toThrow();
    await expect(db.goalProgressEntry.delete({ where: { id } })).rejects.toThrow();
    // CHECKs: a void carries no amount; a record replaces nothing; amounts are non-zero.
    await expect(
      db.goalProgressEntry.create({
        data: { goalId: goal.id, userId: who.id, kind: 'record', amount: 0, entryDate: new Date() },
      }),
    ).rejects.toThrow();
    await expect(
      db.goalProgressEntry.create({
        data: {
          goalId: goal.id,
          userId: who.id,
          kind: 'void',
          amount: 1,
          entryDate: new Date(),
          replacesId: id,
        },
      }),
    ).rejects.toThrow();
    await expect(
      db.goalMilestone.create({
        data: { goalId: goal.id, userId: who.id, title: 'x', position: 0, done: true },
      }),
    ).rejects.toThrow();
    expect(await db.goalProgressEntry.count({ where: { goalId: goal.id } })).toBe(1);
  });

  it('archived goals are read-only; deleted goals hide their milestones and history', async () => {
    const who = await signedUp('states');
    const goal = await createGoal(who);
    await addMilestone(who, goal.id, { title: 'Step' });
    await record(who, goal.id, { amount: 3 });
    await as(who, 'post', `/goals/${goal.id}/archive`).expect(200);
    const read = (await as(who, 'get', `/goals/${goal.id}/progress`).expect(200)).body;
    expect(read.summary.current).toBe(3);
    const archived = await as(who, 'post', `/goals/${goal.id}/progress-entries`)
      .send({ kind: 'record', amount: 1 })
      .expect(409);
    expect(archived.body.error.code).toBe('GOAL_ARCHIVED');
    const archivedMs = await as(who, 'post', `/goals/${goal.id}/milestones`)
      .send({ title: 'No' })
      .expect(409);
    expect(archivedMs.body.error.code).toBe('GOAL_ARCHIVED');
    await as(who, 'post', `/goals/${goal.id}/restore`).expect(200);
    await record(who, goal.id, { amount: 1 });

    await as(who, 'delete', `/goals/${goal.id}`).expect(204);
    await as(who, 'get', `/goals/${goal.id}/progress`).expect(404);
    await as(who, 'post', `/goals/${goal.id}/milestones`).send({ title: 'No' }).expect(404);
    await as(who, 'post', `/goals/${goal.id}/undelete`).expect(200);
    const back = (await as(who, 'get', `/goals/${goal.id}/progress`).expect(200)).body;
    expect(back.summary.current).toBe(4);
    expect(back.milestones).toHaveLength(1);

    // The purge erases the goal with its milestones and history (cascade through the trigger).
    await as(who, 'delete', `/goals/${goal.id}`).expect(204);
    await db.goal.update({
      where: { id: goal.id },
      data: { deletedAt: new Date(Date.now() - 31 * DAY_MS) },
    });
    await new GoalPurgeService(db as unknown as PrismaService).purge();
    expect(await db.goalMilestone.count({ where: { goalId: goal.id } })).toBe(0);
    expect(await db.goalProgressEntry.count({ where: { goalId: goal.id } })).toBe(0);
  });

  it('concurrent records never lose an entry', async () => {
    const who = await signedUp('concurrent');
    const goal = await createGoal(who);
    await Promise.all(
      Array.from({ length: 8 }, () =>
        as(who, 'post', `/goals/${goal.id}/progress-entries`)
          .send({ kind: 'record', amount: 1.5 })
          .expect(201),
      ),
    );
    const view = (await as(who, 'get', `/goals/${goal.id}/progress`).expect(200)).body;
    expect(view.summary.current).toBe(12);
    expect(view.goalVersion).toBe(9);
  });

  it('the export carries milestones and every entry; the account purge erases them', async () => {
    const who = await signedUp('export');
    const goal = await createGoal(who);
    await addMilestone(who, goal.id, { title: 'Halfway', targetAmount: 50 });
    const view = await record(who, goal.id, { amount: 8 });
    await as(who, 'post', `/goals/${goal.id}/progress-entries`)
      .send({ kind: 'void', replacesId: view.entries[0]!.id })
      .expect(201);
    const registry = new UserDataExportRegistry();
    new GoalsDataExportContributor(registry).onModuleInit();
    const file = await new UserDataExportService(
      db as unknown as PrismaService,
      registry,
    ).exportFor(who.id);
    const section = file.sections.goals as {
      milestones: { goalId: string; title: string }[];
      progressEntries: { kind: string; amount: number | null }[];
    };
    expect(section.milestones).toEqual([
      expect.objectContaining({ goalId: goal.id, title: 'Halfway', targetAmount: 50 }),
    ]);
    expect(section.progressEntries.map((e) => [e.kind, e.amount])).toEqual([
      ['record', 8],
      ['void', null],
    ]);

    await db.user.update({
      where: { id: who.id },
      data: { deletedAt: new Date(Date.now() - 31 * DAY_MS) },
    });
    await new AccountPurgeService(db as unknown as PrismaService).purgeExpired();
    expect(await db.goalMilestone.count({ where: { userId: who.id } })).toBe(0);
    expect(await db.goalProgressEntry.count({ where: { userId: who.id } })).toBe(0);
  });
});
