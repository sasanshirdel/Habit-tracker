import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { addDays, isoWeekdayOf, localDateAt, parseLocalDate } from '@habit/habit-engine';
import type {
  Experiment,
  ExperimentList,
  Recommendation,
  RecommendationList,
} from '@habit/shared-types';
import { habitDefinitionSchema } from '@habit/shared-validation';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { HabitRepository } from '../src/modules/habits/index.js';
import { ExperimentsAdvanceHandler } from '../src/modules/recommendations/index.js';
import {
  experimentListSchema,
  experimentSchema,
} from '../src/modules/recommendations/experiments.schemas.js';
import { ExperimentService } from '../src/modules/recommendations/experiments.service.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P6-05, ADR-0059): improvement experiments on a real PostgreSQL + Redis —
// create (standalone or from an accepted recommendation, which moves to `experimenting`), the
// windows and caps, PATCH rules, cancel (the recommendation goes back to `accepted`), evaluation
// by the advance job on the user's local date (idempotent; the recommendation becomes `evaluated`
// with the computed outcome), owner-only rows, 409 VERSION_CONFLICT, the export and the cascade.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const DAY_MS = 24 * 60 * 60 * 1000;
/** A minimal stored insight snapshot for recommendations created directly in the database. */
const OVERLOAD_SNAPSHOT = {
  type: 'task_overload',
  subject: { kind: 'tasks', id: null, name: null },
  successMeasure: { key: 'insights.types.task_overload.success', params: { weeks: 2 } },
};

describe('experiments (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let repo: HabitRepository;
  let service: ExperimentService;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `203.0.113.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());
  const today = () => localDateAt(new Date(), 'UTC');

  async function signedUp(label: string) {
    const email = `exps.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'en', timezone: 'UTC' })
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

  /** A daily habit started `days` ago, done on the past days `done` says. */
  async function habitWith(who: Signed, name: string, days: number, done: (d: string) => boolean) {
    const t = today();
    const startsOn = addDays(t, -days);
    const { habit } = await repo.createHabit(who.id, {
      definition: habitDefinitionSchema.parse({
        type: 'binary',
        unit: null,
        schedule: { kind: 'daily' },
        target: null,
        graceDays: 0,
      }),
      name,
      description: null,
      icon: null,
      color: null,
      categoryId: null,
      startsOn,
      endsOn: null,
      preferredTime: null,
      position: 0,
    });
    const data = [];
    for (let d = startsOn; d < t; d = addDays(d, 1)) {
      if (!done(d)) continue;
      data.push({
        userId: who.id,
        habitId: habit.id,
        habitType: 'binary' as const,
        localDate: new Date(`${d}T00:00:00Z`),
        value: 1,
      });
    }
    if (data.length > 0) await db.habitOccurrence.createMany({ data });
    return habit;
  }

  const post = (who: Signed, path: string) =>
    http()
      .post(`/api/v1${path}`)
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', who.csrf);
  const patch = (who: Signed, path: string) =>
    http()
      .patch(`/api/v1${path}`)
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', who.csrf);
  const get = (who: Signed, path: string) => http().get(`/api/v1${path}`).set('Cookie', who.cookie);
  const list = async (who: Signed) =>
    (await get(who, '/experiments').expect(200)).body as ExperimentList;

  const body = (over: Record<string, unknown> = {}) => ({
    hypothesis: 'Doing it right after breakfast makes it stick',
    change: 'Move the habit to the morning',
    metricId: 'focus.time',
    subject: { kind: 'focus' },
    startDate: today(),
    durationDays: 7,
    successRule: { kind: 'at_least', value: 600 },
    ...over,
  });
  const create = async (who: Signed, over: Record<string, unknown> = {}) =>
    (await post(who, '/experiments').send(body(over)).expect(201)).body as Experiment;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}experiments`;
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
    repo = new HabitRepository(db as unknown as PrismaService);
    service = app.get(ExperimentService);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
  });

  it('requires a session, and the CSRF token to write', async () => {
    expect((await http().get('/api/v1/experiments').expect(401)).body.error.code).toBe(
      'UNAUTHENTICATED',
    );
    const who = await signedUp('csrf');
    const res = await http()
      .post('/api/v1/experiments')
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .send(body());
    expect(res.status).toBe(403);
    const empty = await list(who);
    expect(experimentListSchema.parse(empty)).toEqual(empty);
    expect(empty).toMatchObject({ data: [], today: today(), calendar: 'gregorian' });
  });

  it('a running experiment: progress, PATCH rules, version conflict, evaluate only once closed', async () => {
    const who = await signedUp('running');
    const exp = await create(who);
    expect(experimentSchema.parse(exp)).toEqual(exp);
    expect(exp).toMatchObject({
      status: 'running',
      phase: 'running',
      durationDays: 7,
      window: { from: today(), to: addDays(today(), 6) },
      baseline: { from: addDays(today(), -7), to: addDays(today(), -1) },
      progress: { day: 1, of: 7, soFar: { value: 0, counts: { seconds: 0, days: 1 } } },
      evaluation: null,
      recommendationId: null,
      version: 1,
    });
    expect(exp.startedAt).not.toBeNull();
    const notClosed = await post(who, `/experiments/${exp.id}/evaluate`).send({
      expectedVersion: 1,
    });
    expect(notClosed.status).toBe(409);
    expect(notClosed.body.error.details).toMatchObject({ reason: 'window_open' });
    const dates = await patch(who, `/experiments/${exp.id}`).send({
      expectedVersion: 1,
      durationDays: 14,
    });
    expect(dates.status).toBe(409);
    expect(dates.body.error.details).toMatchObject({ reason: 'not_planned' });
    const texts = await patch(who, `/experiments/${exp.id}`)
      .send({ expectedVersion: 1, hypothesis: 'Reworded', conclusion: '  Mornings were easier  ' })
      .expect(200);
    expect(texts.body).toMatchObject({
      hypothesis: 'Reworded',
      conclusion: 'Mornings were easier',
      version: 2,
    });
    const stale = await patch(who, `/experiments/${exp.id}`).send({
      expectedVersion: 1,
      conclusion: null,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: 2 },
    });
    expect((await get(who, `/experiments/${exp.id}`).expect(200)).body).toMatchObject({
      version: 2,
    });
  });

  it('a planned experiment changes its dates and rule; a bad rule is 400; the job starts it', async () => {
    const who = await signedUp('planned');
    const exp = await create(who, { startDate: addDays(today(), 2) });
    expect(exp).toMatchObject({
      status: 'planned',
      phase: 'planned',
      progress: null,
      startedAt: null,
    });
    const changed = await patch(who, `/experiments/${exp.id}`)
      .send({
        expectedVersion: 1,
        durationDays: 14,
        successRule: { kind: 'improve_by', value: 300 },
      })
      .expect(200);
    expect(changed.body).toMatchObject({
      durationDays: 14,
      window: { from: addDays(today(), 2), to: addDays(today(), 15) },
      baseline: { from: addDays(today(), -12), to: addDays(today(), 1) },
      successRule: { kind: 'improve_by', value: 300 },
    });
    const bad = await patch(who, `/experiments/${exp.id}`).send({
      expectedVersion: 2,
      successRule: { kind: 'at_least', value: 1.5 },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    expect(await service.advanceUser(who.id)).toEqual({ started: 0, evaluated: 0 });
    const later = new Date(Date.now() + 2 * DAY_MS);
    expect(await service.advanceUser(who.id, { now: later })).toEqual({ started: 1, evaluated: 0 });
    expect(await service.advanceUser(who.id, { now: later })).toEqual({ started: 0, evaluated: 0 });
    const row = await db.experiment.findUniqueOrThrow({ where: { id: exp.id } });
    expect(row.status).toBe('running');
  });

  it('a window that has closed is evaluated at once: baseline vs result from the habit', async () => {
    const who = await signedUp('closed');
    const start = addDays(today(), -14);
    // Experiment window: every day done (7 of 7); baseline: only even days of the month.
    const habit = await habitWith(who, 'Walk', 30, (d) =>
      d >= start ? true : Number(d.slice(8)) % 2 === 0,
    );
    const exp = await create(who, {
      metricId: 'habits.completion_rate',
      subject: { kind: 'habit', id: habit.id },
      startDate: start,
      durationDays: 7,
      successRule: { kind: 'improve_by', value: 0.2 },
    });
    expect(exp).toMatchObject({
      status: 'completed',
      phase: 'completed',
      outcome: 'helped',
      subject: { kind: 'habit', id: habit.id, name: 'Walk', weekday: null },
      evaluation: {
        result: { value: 1, sampleSize: 7, counts: { completed: 7, missed: 0 } },
        outcome: 'helped',
        rulesVersion: 1,
      },
    });
    expect(exp.evaluation!.baseline.sampleSize).toBe(7);
    expect(exp.evaluation!.baseline.value!).toBeLessThan(0.8);
    const row = await db.experiment.findUniqueOrThrow({ where: { id: exp.id } });
    expect(row).toMatchObject({
      resultValue: 1,
      resultSamples: 7,
      outcome: 'helped',
      rulesVersion: 1,
    });
    // Completed: no cancel, no second evaluation.
    const again = await post(who, `/experiments/${exp.id}/cancel`).send({
      expectedVersion: exp.version,
    });
    expect(again.status).toBe(409);
    expect(again.body.error.details).toMatchObject({
      reason: 'invalid_transition',
      status: 'completed',
    });
  });

  it('from an accepted recommendation: experimenting, cancel → accepted, then the job evaluates it', async () => {
    const who = await signedUp('rec');
    // Done on every past day except Mondays → a high-completion insight.
    const habit = await habitWith(who, 'Stretch', 91, (d) => isoWeekdayOf(parseLocalDate(d)) !== 1);
    await post(who, '/recommendations/sync').send().expect(200);
    const recs = (await get(who, '/recommendations').expect(200)).body as RecommendationList;
    const rec = recs.data.find((r) => r.subjectId === habit.id)!;
    expect(rec).toBeDefined();
    const notAccepted = await post(who, '/experiments').send(
      body({
        recommendationId: rec.id,
        metricId: 'habits.completion_rate',
        subject: { kind: 'habit', id: habit.id },
        successRule: { kind: 'at_least', value: 0.8 },
      }),
    );
    expect(notAccepted.status).toBe(409);
    expect(notAccepted.body.error.details).toMatchObject({ reason: 'recommendation_not_accepted' });
    await post(who, `/recommendations/${rec.id}/transition`)
      .send({ to: 'accepted', expectedVersion: rec.version })
      .expect(200);
    const fromRec = {
      recommendationId: rec.id,
      metricId: 'habits.completion_rate',
      subject: { kind: 'habit', id: habit.id },
      successRule: { kind: 'at_least', value: 0.8 },
    };
    const exp = await create(who, fromRec);
    const recNow = async () =>
      (
        (await get(who, '/recommendations?status=accepted,experimenting,evaluated').expect(200))
          .body as RecommendationList
      ).data.find((r) => r.id === rec.id) as Recommendation;
    expect(await recNow()).toMatchObject({ status: 'experimenting' });
    // One experiment per recommendation at a time.
    const second = await post(who, '/experiments').send(body(fromRec));
    expect(second.status).toBe(409);
    const cancelled = await post(who, `/experiments/${exp.id}/cancel`)
      .send({ expectedVersion: exp.version })
      .expect(200);
    expect(cancelled.body).toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    expect(await recNow()).toMatchObject({ status: 'accepted' });

    const again = await create(who, fromRec);
    expect(await recNow()).toMatchObject({ status: 'experimenting' });
    // The window closes after 7 days; the job evaluates on the user's local date.
    const after = new Date(Date.now() + 8 * DAY_MS);
    expect(await service.advanceUser(who.id, { now: after })).toEqual({ started: 0, evaluated: 1 });
    expect(await service.advanceUser(who.id, { now: after })).toEqual({ started: 0, evaluated: 0 });
    const done = (await get(who, `/experiments/${again.id}`).expect(200)).body as Experiment;
    expect(done.status).toBe('completed');
    expect(['helped', 'no_change', 'unclear']).toContain(done.outcome);
    expect(await recNow()).toMatchObject({ status: 'evaluated', outcome: done.outcome });
  });

  it('the advance handler runs over every user with open experiments without failing', async () => {
    const who = await signedUp('handler');
    await create(who, { startDate: addDays(today(), -10), durationDays: 7 }).then((e) =>
      expect(e.status).toBe('completed'),
    );
    const open = await create(who);
    await new ExperimentsAdvanceHandler(service).handle();
    expect((await db.experiment.findUniqueOrThrow({ where: { id: open.id } })).status).toBe(
      'running',
    );
  });

  it('caps, the start range and the subject are checked', async () => {
    const who = await signedUp('caps');
    const far = await post(who, '/experiments').send(body({ startDate: addDays(today(), 31) }));
    expect(far.status).toBe(409);
    expect(far.body.error.details).toMatchObject({ reason: 'start_out_of_range' });
    const ghost = await post(who, '/experiments').send(
      body({
        metricId: 'habits.completion_rate',
        subject: { kind: 'habit', id: '0195f6b4-6e2c-7a3e-9c4d-2f1a3b4c5d6e' },
        successRule: { kind: 'at_least', value: 0.8 },
      }),
    );
    expect(ghost.status).toBe(409);
    expect(ghost.body.error.details).toMatchObject({ reason: 'subject_not_found' });
    for (let i = 0; i < 3; i += 1) await create(who);
    const fourth = await post(who, '/experiments').send(body());
    expect(fourth.status).toBe(409);
    expect(fourth.body.error.details).toMatchObject({ reason: 'active_limit' });
    const bad = await post(who, '/experiments').send(body({ durationDays: 10 }));
    expect(bad.status).toBe(400);
  });

  it('rows are the owner’s only', async () => {
    const owner = await signedUp('owner');
    const other = await signedUp('other');
    const habit = await habitWith(owner, 'Read', 10, () => true);
    const exp = await create(owner);
    expect((await get(other, `/experiments/${exp.id}`)).status).toBe(404);
    expect(
      (await patch(other, `/experiments/${exp.id}`).send({ expectedVersion: 1, conclusion: 'x' }))
        .status,
    ).toBe(404);
    expect(
      (await post(other, `/experiments/${exp.id}/cancel`).send({ expectedVersion: 1 })).status,
    ).toBe(404);
    expect(
      (await post(other, `/experiments/${exp.id}/evaluate`).send({ expectedVersion: 1 })).status,
    ).toBe(404);
    expect((await list(other)).data).toEqual([]);
    const foreignHabit = await post(other, '/experiments').send(
      body({
        metricId: 'habits.completion_rate',
        subject: { kind: 'habit', id: habit.id },
        successRule: { kind: 'at_least', value: 0.8 },
      }),
    );
    expect(foreignHabit.status).toBe(409);
    expect(foreignHabit.body.error.details).toMatchObject({ reason: 'subject_not_found' });
    const rec = await db.recommendation.create({
      data: {
        userId: owner.id,
        insightId: 'v1:task_overload:tasks:-:2026-01-01..2026-01-07',
        insightKey: 'task_overload:tasks:-',
        type: 'task_overload',
        subjectKind: 'tasks',
        status: 'accepted',
        rulesVersion: 1,
        insight: OVERLOAD_SNAPSHOT,
        detectedAt: new Date(),
        acceptedAt: new Date(),
      },
    });
    const foreignRec = await post(other, '/experiments').send(body({ recommendationId: rec.id }));
    expect(foreignRec.status).toBe(404);
    expect((await get(other, '/experiments/not-a-uuid')).status).toBe(400);
  });

  it('the export carries experiments; a deleted recommendation detaches; rows cascade with the account', async () => {
    const who = await signedUp('export');
    const rec = await db.recommendation.create({
      data: {
        userId: who.id,
        insightId: 'v1:task_overload:tasks:-:2026-01-01..2026-01-07',
        insightKey: 'task_overload:tasks:-',
        type: 'task_overload',
        subjectKind: 'tasks',
        status: 'accepted',
        rulesVersion: 1,
        insight: OVERLOAD_SNAPSHOT,
        detectedAt: new Date(),
        acceptedAt: new Date(),
      },
    });
    const exp = await create(who, {
      recommendationId: rec.id,
      metricId: 'tasks.on_time_rate',
      subject: { kind: 'tasks' },
      successRule: { kind: 'improve_by', value: 0.1 },
    });
    await patch(who, `/experiments/${exp.id}`)
      .send({ expectedVersion: 1, conclusion: 'Export note' })
      .expect(200);
    const exported = await post(who, '/account/export').send().expect(200);
    const section = exported.body.sections.recommendations as { experiments: Experiment[] };
    expect(section.experiments).toHaveLength(1);
    expect(section.experiments[0]).toMatchObject({
      id: exp.id,
      conclusion: 'Export note',
      recommendationId: rec.id,
    });

    await db.recommendation.delete({ where: { id: rec.id } });
    expect(
      (await db.experiment.findUniqueOrThrow({ where: { id: exp.id } })).recommendationId,
    ).toBeNull();
    // The database keeps the windows consistent.
    await expect(
      db.experiment.update({ where: { id: exp.id }, data: { durationDays: 10 } }),
    ).rejects.toThrow();
    await db.user.delete({ where: { id: who.id } });
    expect(await db.experiment.count({ where: { userId: who.id } })).toBe(0);
  });
});
