import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { addDays, isoWeekdayOf, localDateAt, parseLocalDate } from '@habit/habit-engine';
import type { InsightsResponse } from '@habit/shared-types';
import { habitDefinitionSchema } from '@habit/shared-validation';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { HabitRepository } from '../src/modules/habits/index.js';
import { insightsSchema } from '../src/modules/analytics/insights.schemas.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P6-03, ADR-0057): `GET /insights` on a real PostgreSQL + Redis — a
// session is required, an account with twelve weeks of data gets evidence-backed insights about
// its own habit only, a new account gets none, and nothing is written.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';

describe('insights (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let repo: HabitRepository;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());
  const today = () => localDateAt(new Date(), 'UTC');

  async function signedUp(label: string) {
    const email = `insights.${label}.${Date.now()}.${++seq}@example.test`;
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
    return { id, cookie };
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

  const insights = async (who: Signed) =>
    (await http().get('/api/v1/insights').set('Cookie', who.cookie).expect(200))
      .body as InsightsResponse;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}insights`;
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

  it('requires a session', async () => {
    const res = await http().get('/api/v1/insights').expect(401);
    expect(res.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('a new account has no insights (not enough data)', async () => {
    const who = await signedUp('empty');
    const res = await insights(who);
    expect(insightsSchema.parse(res)).toEqual(res);
    expect(res).toMatchObject({
      today: today(),
      timeZone: 'UTC',
      weekStart: 'monday',
      calendar: 'gregorian',
      rulesVersion: 1,
      insights: [],
    });
  });

  it('twelve weeks of data give evidence-backed insights about the owner’s habit only', async () => {
    const owner = await signedUp('owner');
    const other = await signedUp('other');
    const habit = await seededHabit(owner, 'Morning walk');
    const otherHabit = await seededHabit(other, 'Evening read');
    const snapshotsBefore = await db.analyticsSnapshot.count({ where: { userId: owner.id } });

    const res = await insights(owner);
    expect(insightsSchema.parse(res)).toEqual(res);
    const weekday = res.insights.find((i) => i.type === 'missed_weekday');
    expect(weekday).toBeDefined();
    expect(weekday!.subject).toEqual({ kind: 'habit', id: habit.id, name: 'Morning walk' });
    expect(weekday!.confidence).toBe('high');
    expect(weekday!.metricId).toBe('habits.weekday_completion');
    expect(weekday!.evidence.values).toMatchObject({ weekday: 1, completed: 0, missed: 12 });
    expect(weekday!.evidence.comparison!.values).toMatchObject({ missed: 0, share: 1 });
    expect(weekday!.range.to < today()).toBe(true);
    expect(weekday!.id).toBe(
      `v1:missed_weekday:habit:${habit.id}:${weekday!.range.from}..${weekday!.range.to}`,
    );
    const completion = res.insights.find((i) => i.type === 'high_completion');
    expect(completion!.subject.id).toBe(habit.id);
    expect(completion!.description.params).toMatchObject({ judgedCount: 28, completedCount: 24 });

    // Isolation: only the caller's own habit appears, in either direction.
    const ids = (r: InsightsResponse) => r.insights.map((i) => i.subject.id).filter(Boolean);
    expect(ids(res).every((id) => id === habit.id)).toBe(true);
    const theirs = await insights(other);
    expect(ids(theirs).length).toBeGreaterThan(0);
    expect(ids(theirs).every((id) => id === otherHabit.id)).toBe(true);
    expect(JSON.stringify(theirs)).not.toContain('Morning walk');

    // Computed on read: the same answer twice, nothing stored.
    expect(await insights(owner)).toEqual(res);
    expect(await db.analyticsSnapshot.count({ where: { userId: owner.id } })).toBe(snapshotsBefore);
  });

  it('archived habits get no per-habit insight', async () => {
    const who = await signedUp('archived');
    const habit = await seededHabit(who, 'Old habit');
    await db.habit.update({ where: { id: habit.id }, data: { archivedAt: new Date() } });
    const res = await insights(who);
    expect(res.insights.filter((i) => i.subject.kind === 'habit')).toEqual([]);
  });
});
