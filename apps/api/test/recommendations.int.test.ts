import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { addDays, isoWeekdayOf, localDateAt, parseLocalDate } from '@habit/habit-engine';
import type {
  InsightsResponse,
  Recommendation,
  RecommendationList,
  RecommendationSyncResult,
} from '@habit/shared-types';
import { habitDefinitionSchema } from '@habit/shared-validation';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { HabitRepository } from '../src/modules/habits/index.js';
import {
  recommendationListSchema,
  recommendationSchema,
  recommendationSyncSchema,
} from '../src/modules/recommendations/recommendations.schemas.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P6-04, ADR-0058): the recommendation lifecycle on a real PostgreSQL +
// Redis — sync turns the caller's insights into recommendations (idempotent, concurrency-safe,
// cooldown after a rejection or an archive), transitions follow the state machine (409 for a
// refused move or a stale version), every row is the owner's only, the export carries the
// feedback, and the rows cascade with the account.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const DAY_MS = 24 * 60 * 60 * 1000;

describe('recommendations (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let repo: HabitRepository;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `203.0.113.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());
  const today = () => localDateAt(new Date(), 'UTC');

  async function signedUp(label: string) {
    const email = `recs.${label}.${Date.now()}.${++seq}@example.test`;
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

  /** A daily habit started 13 weeks ago, completed on every past day except Mondays. */
  async function seededHabit(who: Signed, name: string) {
    const t = today();
    const startsOn = addDays(t, -91);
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
      if (isoWeekdayOf(parseLocalDate(d)) === 1) continue;
      data.push({
        userId: who.id,
        habitId: habit.id,
        habitType: 'binary' as const,
        localDate: new Date(`${d}T00:00:00Z`),
        value: 1,
      });
    }
    await db.habitOccurrence.createMany({ data });
    return habit;
  }

  const post = (who: Signed, path: string) =>
    http()
      .post(`/api/v1${path}`)
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', who.csrf);
  const sync = async (who: Signed) =>
    (await post(who, '/recommendations/sync').send().expect(200)).body as RecommendationSyncResult;
  const list = async (who: Signed, status?: string) =>
    (
      await http()
        .get('/api/v1/recommendations')
        .query(status ? { status } : {})
        .set('Cookie', who.cookie)
        .expect(200)
    ).body as RecommendationList;
  const move = (who: Signed, rec: Pick<Recommendation, 'id' | 'version'>, body: object) =>
    post(who, `/recommendations/${rec.id}/transition`).send({
      expectedVersion: rec.version,
      ...body,
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}recommendations`;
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
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
  });

  it('requires a session, and the CSRF token to sync', async () => {
    expect((await http().get('/api/v1/recommendations').expect(401)).body.error.code).toBe(
      'UNAUTHENTICATED',
    );
    const who = await signedUp('csrf');
    const res = await http()
      .post('/api/v1/recommendations/sync')
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .send();
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CSRF_FAILED');
  });

  it('a new account syncs nothing; the list is empty and never writes', async () => {
    const who = await signedUp('empty');
    const empty = await list(who);
    expect(recommendationListSchema.parse(empty)).toEqual(empty);
    expect(empty).toMatchObject({ data: [], calendar: 'gregorian' });
    expect(Object.values(empty.counts).every((n) => n === 0)).toBe(true);
    const result = await sync(who);
    expect(recommendationSyncSchema.parse(result)).toEqual(result);
    expect(result).toEqual({
      rulesVersion: 1,
      created: 0,
      presented: 0,
      archived: 0,
      suppressed: 0,
      capped: false,
    });
    expect(await db.recommendation.count({ where: { userId: who.id } })).toBe(0);
  });

  it('sync presents the caller’s insights with a snapshot; a second sync changes nothing', async () => {
    const owner = await signedUp('owner');
    const other = await signedUp('other');
    const habit = await seededHabit(owner, 'Morning walk');
    await seededHabit(other, 'Evening read');
    const insights = (await http().get('/api/v1/insights').set('Cookie', owner.cookie).expect(200))
      .body as InsightsResponse;
    expect(insights.insights.length).toBeGreaterThanOrEqual(2);
    expect(await list(owner)).toMatchObject({ data: [] }); // GET does not sync

    const first = await sync(owner);
    expect(first).toMatchObject({ created: insights.insights.length, archived: 0, capped: false });
    expect(first.presented).toBe(Math.min(insights.insights.length, 6));
    const shown = await list(owner);
    expect(recommendationListSchema.parse(shown)).toEqual(shown);
    expect(shown.counts.presented).toBe(first.presented);
    for (const rec of shown.data) {
      expect(recommendationSchema.parse(rec)).toEqual(rec);
      const source = insights.insights.find((i) => i.key === rec.insightKey)!;
      expect(rec.insight).toEqual(source); // the snapshot, with the habit's current name
      expect(rec).toMatchObject({ status: 'presented', version: 1, rulesVersion: 1 });
      expect(rec.timestamps.presentedAt).toBe(rec.timestamps.detectedAt);
    }
    const weekday = shown.data.find((r) => r.type === 'missed_weekday')!;
    expect(weekday).toMatchObject({ subjectKind: 'habit', subjectId: habit.id });
    // The habit's name is not stored in the snapshot (it is joined on read).
    const stored = await db.recommendation.findUniqueOrThrow({ where: { id: weekday.id } });
    expect(JSON.stringify(stored.insight)).not.toContain('Morning walk');

    expect(await sync(owner)).toMatchObject({ created: 0, presented: 0, archived: 0 });
    expect((await list(owner)).data.map((r) => r.id).sort()).toEqual(
      shown.data.map((r) => r.id).sort(),
    );

    // Isolation: the other account sees none of these, and cannot read or move them.
    expect((await list(other, 'presented,detected,archived')).data).toEqual([]);
    const theirs = await move(other, weekday, { to: 'accepted' }).expect(404);
    expect(theirs.body.error.code).toBe('NOT_FOUND');
    await sync(other);
    const otherIds = (await list(other)).data.map((r) => r.subjectId);
    expect(otherIds).not.toContain(habit.id);

    // A renamed habit shows its new name; the stored snapshot stays the same.
    await db.habit.update({ where: { id: habit.id }, data: { name: 'Walk' } });
    const renamed = (await list(owner)).data.find((r) => r.id === weekday.id)!;
    expect(renamed.insight.subject.name).toBe('Walk');
    expect({ ...renamed.insight, subject: null }).toEqual({ ...weekday.insight, subject: null });
  });

  it('follows the state machine: accept → experiment → evaluate → archive; refused moves are 409', async () => {
    const who = await signedUp('flow');
    await seededHabit(who, 'Stretch');
    await sync(who);
    const [rec] = (await list(who)).data;
    expect(rec).toBeDefined();

    const accepted = (await move(who, rec!, { to: 'accepted' }).expect(200)).body as Recommendation;
    expect(accepted).toMatchObject({ status: 'accepted', version: 2 });
    expect(accepted.timestamps.acceptedAt).not.toBeNull();

    // A stale version.
    const stale = await move(who, rec!, { to: 'archived' }).expect(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: 2 },
    });
    // A move the table refuses, and one only the sync makes.
    const back = await move(who, accepted, { to: 'rejected', feedback: { reason: 'other' } });
    expect(back.status).toBe(409);
    expect(back.body.error).toMatchObject({
      code: 'CONFLICT',
      details: {
        reason: 'invalid_transition',
        status: 'accepted',
        allowed: ['experimenting', 'archived'],
      },
    });
    const present = await move(who, accepted, { to: 'presented' }).expect(409);
    expect(present.body.error.details).toMatchObject({ reason: 'invalid_transition' });
    // Malformed: a rejection without a reason, an outcome on the wrong move, an unknown state.
    for (const body of [
      { to: 'rejected' },
      { to: 'experimenting', outcome: 'helped' },
      { to: 'done' },
    ]) {
      const bad = await move(who, accepted, body).expect(400);
      expect(bad.body.error.code).toBe('VALIDATION_FAILED');
    }
    await post(who, `/recommendations/${accepted.id}/transition`)
      .send({ to: 'archived' })
      .expect(400);

    const started = (await move(who, accepted, { to: 'experimenting' }).expect(200))
      .body as Recommendation;
    expect(started.timestamps.experimentStartedAt).not.toBeNull();
    await move(who, started, { to: 'evaluated' }).expect(400);
    const evaluated = (
      await move(who, started, { to: 'evaluated', outcome: 'unclear' }).expect(200)
    ).body as Recommendation;
    expect(evaluated).toMatchObject({ status: 'evaluated', outcome: 'unclear', version: 4 });
    const archived = (await move(who, evaluated, { to: 'archived' }).expect(200))
      .body as Recommendation;
    expect(archived).toMatchObject({ status: 'archived', version: 5 });
    expect(archived.timestamps.rejectedAt).toBeNull();
    const terminal = await move(who, archived, { to: 'accepted' }).expect(409);
    expect(terminal.body.error.details).toMatchObject({ status: 'archived', allowed: [] });

    const filtered = await list(who, 'archived');
    expect(filtered.data.map((r) => r.id)).toEqual([archived.id]);
    expect(filtered.counts.archived).toBe(1);
    // Archived within the cooldown: a sync does not bring the insight back.
    expect((await sync(who)).suppressed).toBeGreaterThanOrEqual(1);
    expect(
      await db.recommendation.count({ where: { userId: who.id, insightKey: rec!.insightKey } }),
    ).toBe(1);
    // Past the cooldown it returns as a new row; the archived one stays as history.
    await db.recommendation.update({
      where: { id: archived.id },
      data: { archivedAt: new Date(Date.now() - 29 * DAY_MS) },
    });
    await sync(who);
    const rows = await db.recommendation.findMany({
      where: { userId: who.id, insightKey: rec!.insightKey },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows.map((r) => r.status)).toEqual(['archived', 'presented']);
  });

  it('a rejection keeps its feedback, suppresses the key for 28 days, then the insight returns', async () => {
    const who = await signedUp('reject');
    await seededHabit(who, 'Read');
    await sync(who);
    const [rec] = (await list(who)).data;
    const rejected = (
      await move(who, rec!, {
        to: 'rejected',
        feedback: { reason: 'already_doing', note: '  I walk anyway.  ' },
      }).expect(200)
    ).body as Recommendation;
    expect(rejected).toMatchObject({
      status: 'rejected',
      feedback: { reason: 'already_doing', note: 'I walk anyway.' },
    });
    expect((await list(who)).data.map((r) => r.id)).not.toContain(rec!.id);
    expect((await list(who, 'rejected,archived')).data.map((r) => r.id)).toEqual([rec!.id]);

    expect((await sync(who)).suppressed).toBeGreaterThanOrEqual(1);
    expect(
      await db.recommendation.count({ where: { userId: who.id, insightKey: rec!.insightKey } }),
    ).toBe(1);

    await db.recommendation.update({
      where: { id: rec!.id },
      data: { rejectedAt: new Date(Date.now() - 28 * DAY_MS - 60_000) },
    });
    const after = await sync(who);
    expect(after.archived).toBeGreaterThanOrEqual(1);
    const rows = await db.recommendation.findMany({
      where: { userId: who.id, insightKey: rec!.insightKey },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows.map((r) => r.status)).toEqual(['archived', 'presented']);
    expect(rows[0]).toMatchObject({
      feedbackReason: 'already_doing',
      feedbackNote: 'I walk anyway.',
    });
  });

  it('concurrent syncs create one row per insight key', async () => {
    const who = await signedUp('race');
    await seededHabit(who, 'Water');
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => sync(who)));
    const rows = await db.recommendation.findMany({ where: { userId: who.id } });
    expect(new Set(rows.map((r) => r.insightKey)).size).toBe(rows.length);
    expect(results.reduce((n, r) => n + r.created, 0)).toBe(rows.length);
  });

  it('the database refuses a second open row per key and an inconsistent row', async () => {
    const who = await signedUp('db');
    await seededHabit(who, 'Journal');
    await sync(who);
    const row = await db.recommendation.findFirstOrThrow({ where: { userId: who.id } });
    const { id: _id, createdAt: _c, updatedAt: _u, ...copy } = row;
    await expect(
      db.recommendation.create({ data: { ...copy, insight: copy.insight as object } }),
    ).rejects.toThrow(/recommendations_one_open_key|Unique constraint/i);
    await expect(
      db.recommendation.update({ where: { id: row.id }, data: { status: 'done' } }),
    ).rejects.toThrow(/recommendations_status_check|check constraint/i);
    await expect(
      db.recommendation.update({ where: { id: row.id }, data: { status: 'rejected' } }),
    ).rejects.toThrow(/recommendations_stamps_check|check constraint/i);
    await expect(
      db.recommendation.update({
        where: { id: row.id },
        data: { feedbackReason: 'other', feedbackNote: 'x'.repeat(501) },
      }),
    ).rejects.toThrow(/recommendations_feedback_check|check constraint/i);
  });

  it('the export carries recommendations with feedback; rows cascade with the account', async () => {
    const who = await signedUp('export');
    await seededHabit(who, 'Floss');
    await sync(who);
    const [rec] = (await list(who)).data;
    await move(who, rec!, {
      to: 'rejected',
      feedback: { reason: 'too_hard', note: 'Export note' },
    }).expect(200);
    const exported = await post(who, '/account/export').send().expect(200);
    const section = exported.body.sections.recommendations as { recommendations: Recommendation[] };
    expect(section.recommendations.length).toBe(
      await db.recommendation.count({ where: { userId: who.id } }),
    );
    expect(section.recommendations.find((r) => r.id === rec!.id)).toMatchObject({
      status: 'rejected',
      feedback: { reason: 'too_hard', note: 'Export note' },
    });

    await db.user.delete({ where: { id: who.id } });
    expect(await db.recommendation.count({ where: { userId: who.id } })).toBe(0);
  });
});
