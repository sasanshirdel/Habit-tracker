import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type {
  PlannerSuggestions,
  PlannerSuggestionsApplied,
  PlannerView,
  Task,
} from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P4-10, ADR-0048): schedule suggestions through the whole app on a real
// PostgreSQL + Redis — the GET is read-only, the apply creates all confirmed blocks or none after
// re-checking the current plan, owner scoping (404), archived / closed tasks, history factor.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const MON = '2030-01-07';
const CHECKED = ['overlap', 'buffer_overlap', 'outside_availability', 'over_capacity'];

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('planner suggestions (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `suggest.${label}.${Date.now()}.${++seq}@example.test`;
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
  const suggest = async (who: Signed, date = MON) =>
    (await as(who, 'get', `/planner/suggestions?date=${date}`).expect(200))
      .body as PlannerSuggestions;
  const blockCount = (who: Signed) => db.plannerBlock.count({ where: { userId: who.id } });
  const toApply = (s: PlannerSuggestions) =>
    s.blocks.map((b) => ({
      taskId: b.taskId,
      startMinute: b.startMinute,
      endMinute: b.endMinute,
      bufferBeforeMinutes: b.bufferBeforeMinutes,
      bufferAfterMinutes: b.bufferAfterMinutes,
    }));

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}suggest`;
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

  it('proposes a ranked, non-overbooked day and changes nothing', async () => {
    const who = await signedUp('read');
    const low = await createTask(who, { title: 'Low', priority: 'low', estimatedMinutes: 60 });
    const due = await createTask(who, { title: 'Due', dueDate: MON, estimatedMinutes: 45 });
    const first = await createTask(who, { title: 'First', urgent: true, important: true });
    const done = await createTask(who, { title: 'Done' });
    await as(who, 'patch', `/tasks/${done.id}`).send({ status: 'completed' }).expect(200);
    const parent = await createTask(who, { title: 'Parent', priority: 'low' });
    await createTask(who, { title: 'Sub', parentId: parent.id, priority: 'critical' });
    await createTask(who, { title: 'Later', startDate: '2030-02-01' });
    await as(who, 'post', '/planner/blocks')
      .send({ date: MON, startMinute: 585, endMinute: 630, kind: 'event', title: 'Call' })
      .expect(201);
    const before = await blockCount(who);

    const s = await suggest(who);
    expect(await blockCount(who)).toBe(before);
    expect(s).toMatchObject({
      date: MON,
      timeZone: 'Asia/Tehran',
      startMinute: 540,
      endMinute: 1020,
      earliestStartMinute: 540,
      historyFactor: null,
    });
    expect(s.blocks.map((b) => [b.title, b.startMinute, b.endMinute, b.reasons])).toEqual([
      // Due ranks first, but 540..585 plus its 5-minute buffer would run into the call.
      ['First', 540, 570, ['do_first']],
      ['Due', 630, 675, ['due_today']],
      ['Low', 690, 750, []],
      ['Parent', 765, 795, []],
    ]);
    expect(s.blocks[0]!.durationSource).toBe('default');
    expect(s.blocks[1]!.durationSource).toBe('estimate');
    expect(s.unfit).toEqual([]);
    expect(s.totals).toMatchObject({ consideredTasks: 4, alreadyPlannedTasks: 0 });
    expect(s.blocks.map((b) => b.taskId)).toEqual([first.id, due.id, low.id, parent.id]);
  });

  it('applies a confirmed subset in one go, then refuses a second apply (all or none)', async () => {
    const who = await signedUp('apply');
    await createTask(who, { title: 'A', priority: 'high', estimatedMinutes: 60 });
    await createTask(who, { title: 'B', estimatedMinutes: 30 });
    await createTask(who, { title: 'C', priority: 'low', estimatedMinutes: 30 });
    const s = await suggest(who);
    expect(s.blocks).toHaveLength(3);
    const chosen = toApply(s).filter((_, i) => i !== 1);
    chosen[1] = { ...chosen[1]!, startMinute: 900, endMinute: 930 };
    const applied = (
      await as(who, 'post', '/planner/suggestions/apply')
        .send({ date: MON, blocks: chosen })
        .expect(201)
    ).body as PlannerSuggestionsApplied;
    expect(applied.blocks.map((b) => [b.title, b.kind, b.startMinute, b.endMinute])).toEqual([
      ['A', 'task', 540, 600],
      ['C', 'task', 900, 930],
    ]);
    const v = (await as(who, 'get', `/planner?from=${MON}&to=${MON}`).expect(200))
      .body as PlannerView;
    expect(v.blocks).toHaveLength(2);
    expect(v.conflicts.filter((c) => CHECKED.includes(c.type))).toEqual([]);

    const again = await as(who, 'post', '/planner/suggestions/apply')
      .send({ date: MON, blocks: [...chosen, toApply(s)[1]!] })
      .expect(409);
    expect(again.body.error.code).toBe('SUGGESTION_CONFLICT');
    expect(again.body.error.details.problems).toEqual(
      expect.arrayContaining([
        { kind: 'already_planned', index: 0 },
        { kind: 'overlap', index: 0 },
        { kind: 'already_planned', index: 1 },
      ]),
    );
    expect(await blockCount(who)).toBe(2);

    // The next suggestion skips the planned tasks and works around them.
    const next = await suggest(who);
    expect(next.totals.alreadyPlannedTasks).toBe(2);
    expect(next.blocks.map((b) => [b.title, b.startMinute])).toEqual([['B', 615]]);
  });

  it('refuses a set that the current plan no longer fits, creating nothing', async () => {
    const who = await signedUp('stale');
    await createTask(who, { title: 'X', estimatedMinutes: 60 });
    await createTask(who, { title: 'Y', estimatedMinutes: 60 });
    const s = await suggest(who);
    await as(who, 'post', '/planner/blocks')
      .send({ date: MON, startMinute: 660, endMinute: 720, kind: 'event', title: 'Meeting' })
      .expect(201);
    const res = await as(who, 'post', '/planner/suggestions/apply')
      .send({ date: MON, blocks: toApply(s) })
      .expect(409);
    expect(res.body.error.code).toBe('SUGGESTION_CONFLICT');
    expect(res.body.error.details.problems).toEqual([{ kind: 'overlap', index: 1 }]);
    expect(await blockCount(who)).toBe(1);

    const outside = await as(who, 'post', '/planner/suggestions/apply')
      .send({ date: MON, blocks: [{ ...toApply(s)[0]!, startMinute: 1005, endMinute: 1035 }] })
      .expect(409);
    expect(outside.body.error.details.problems).toEqual([
      { kind: 'outside_availability', index: 0 },
    ]);
    const past = await as(who, 'post', '/planner/suggestions/apply')
      .send({ date: '2020-01-06', blocks: [toApply(s)[0]!] })
      .expect(409);
    expect(past.body.error.details.problems).toEqual([{ kind: 'past', index: 0 }]);
    expect(await blockCount(who)).toBe(1);
  });

  it('checks tasks: another user’s → 404, archived → 409, closed → 409; malformed → 400', async () => {
    const who = await signedUp('own');
    const other = await signedUp('other');
    const foreign = await createTask(other, { title: 'Theirs' });
    const archived = await createTask(who, { title: 'Archived' });
    await as(who, 'post', `/tasks/${archived.id}/archive`).send({}).expect(200);
    const closed = await createTask(who, { title: 'Closed' });
    await as(who, 'patch', `/tasks/${closed.id}`).send({ status: 'cancelled' }).expect(200);
    const slot = { startMinute: 600, endMinute: 630 };
    const send = (taskId: string, extra: Record<string, unknown> = {}) =>
      as(who, 'post', '/planner/suggestions/apply').send({
        date: MON,
        blocks: [{ taskId, ...slot, ...extra }],
      });
    expect((await send(foreign.id).expect(404)).body.error.code).toBe('NOT_FOUND');
    expect((await send(archived.id).expect(409)).body.error.code).toBe('TASK_ARCHIVED');
    const closedRes = await send(closed.id).expect(409);
    expect(closedRes.body.error.details.problems).toEqual([{ kind: 'task_not_open', index: 0 }]);
    expect((await send(closed.id, { startMinute: 605 }).expect(400)).body.error.code).toBe(
      'VALIDATION_FAILED',
    );
    expect(
      (await as(who, 'get', '/planner/suggestions?date=nope').expect(400)).body.error.code,
    ).toBe('VALIDATION_FAILED');
    // Someone else's suggestions never include your tasks.
    expect((await suggest(other)).blocks.map((b) => b.title)).toEqual(['Theirs']);
    expect(await blockCount(who)).toBe(0);
  });

  it('adjusts estimates by recent estimate-vs-actual history and reports what did not fit', async () => {
    const who = await signedUp('history');
    for (let i = 0; i < 3; i += 1) {
      const t = await createTask(who, { title: `Old ${i}`, estimatedMinutes: 60 });
      await db.task.update({
        where: { id: t.id },
        data: { status: 'completed', completedAt: new Date(), actualMinutes: 90 },
      });
    }
    await as(who, 'put', '/planner/availability')
      .send({
        days: [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
          weekday,
          startMinute: weekday === 1 ? 540 : null,
          endMinute: weekday === 1 ? 720 : null,
        })),
      })
      .expect(200);
    await createTask(who, { title: 'Big', estimatedMinutes: 600, dueDate: MON });
    await createTask(who, { title: 'Est', estimatedMinutes: 60 });
    const s = await suggest(who);
    expect(s.historyFactor).toBe(1.5);
    expect(s.blocks.map((b) => [b.title, b.durationMinutes, b.durationSource])).toEqual([
      ['Est', 90, 'estimate_adjusted'],
    ]);
    expect(s.unfit.map((u) => [u.title, u.reason])).toEqual([['Big', 'too_long']]);
    const off = await suggest(who, '2030-01-08');
    expect(off.unfit.map((u) => u.reason)).toEqual(['day_unavailable', 'day_unavailable']);
  });
});
