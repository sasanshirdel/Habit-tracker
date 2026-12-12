import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { addDays, localDateAt, METRICS_LIMITS } from '@habit/habit-engine';
import { habitDefinitionSchema, type HabitDefinitionInput } from '@habit/shared-validation';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import {
  HabitMetricsService,
  HabitNotFoundError,
  HabitRepository,
  toDbDate,
} from '../src/modules/habits/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P3-05, ADR-0034): streaks and consistency computed from real PostgreSQL
// rows — records, vacations, archive, the user's time zone and calendar, the bounded history —
// and the HTTP route through the whole API (session, validation, error envelope, owner scoping).
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

/** 08:00 UTC on 2026-11-28 = 11:30 in Tehran (today 2026-11-28) = 00:00 in Los Angeles. */
const NOW = new Date('2026-11-28T08:00:00Z');
const TODAY = '2026-11-28';

describe('habit metrics (real PostgreSQL)', () => {
  let db: PrismaClient;
  let repo: HabitRepository;
  let service: HabitMetricsService;
  let seq = 0;

  const newUser = async (
    timezone = 'Asia/Tehran',
    calendar: 'gregorian' | 'solar_hijri' = 'gregorian',
  ) => {
    const user = await db.user.create({
      data: { email: `metrics.${Date.now()}.${++seq}@example.test` },
    });
    await db.userPreference.create({
      data: {
        userId: user.id,
        locale: 'en',
        timezone,
        weekStart: calendar === 'solar_hijri' ? 'saturday' : 'monday',
        calendar,
      },
    });
    return user;
  };
  const newHabit = async (
    userId: string,
    startsOn: string,
    over: Partial<HabitDefinitionInput> = {},
  ) =>
    (
      await repo.createHabit(userId, {
        definition: habitDefinitionSchema.parse({
          type: 'binary',
          unit: null,
          schedule: { kind: 'daily' },
          target: null,
          graceDays: 0,
          ...over,
        }),
        name: 'Read',
        description: null,
        icon: null,
        color: null,
        categoryId: null,
        startsOn,
        endsOn: null,
        preferredTime: null,
        position: 0,
      })
    ).habit;
  /** Records `value` on every day of `from..to` (inclusive), straight into the table. */
  const record = async (
    userId: string,
    habit: Awaited<ReturnType<typeof newHabit>>,
    from: string,
    to: string,
    value: number | null = 1,
  ) => {
    const data = [];
    for (let d = from; d <= to; d = addDays(d, 1)) {
      data.push({
        userId,
        habitId: habit.id,
        habitType: habit.type,
        localDate: toDbDate(d),
        value,
        skipped: value === null,
      });
    }
    await db.habitOccurrence.createMany({ data });
  };
  const metrics = (
    userId: string,
    habitId: string,
    query: { from?: string; to?: string } = {},
    now = NOW,
  ) => service.metrics(userId, habitId, query, { now });

  beforeAll(() => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    repo = new HabitRepository(db as unknown as PrismaService);
    service = new HabitMetricsService(db as unknown as PrismaService);
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  it('daily habit: current and longest streak, rate and series from the stored records', async () => {
    const user = await newUser();
    const habit = await newHabit(user.id, '2026-11-01');
    await record(user.id, habit, '2026-11-01', '2026-11-20');
    await record(user.id, habit, '2026-11-21', '2026-11-21', 0); // recorded "not done"
    await record(user.id, habit, '2026-11-22', '2026-11-27');
    const m = await metrics(user.id, habit.id, { from: '2026-11-01', to: TODAY });
    expect(m).toMatchObject({
      habitId: habit.id,
      today: TODAY,
      unit: 'day',
      from: '2026-11-01',
      to: TODAY,
      history: { from: '2026-11-01', to: TODAY, complete: true },
      currentStreak: { length: 6, start: '2026-11-22', end: '2026-11-27' },
      longestStreak: { length: 20, start: '2026-11-01', end: '2026-11-20' },
      completion: { completed: 26, missed: 1, skipped: 0, open: 1, rate: 26 / 27 },
    });
    expect(m.streaks).toHaveLength(2);
    expect(m.monthly).toEqual([
      expect.objectContaining({ start: '2026-11-01', end: '2026-11-30', completed: 26 }),
    ]);
    // Monday weeks: 2026-10-26..11-01 is the first (partial) week of the window.
    expect(m.weekly[0]).toMatchObject({ start: '2026-10-26', partial: true, completed: 1 });
  });

  it('"today" is the profile time zone’s: one instant, two answers (Tehran vs Los Angeles)', async () => {
    const instant = new Date('2026-11-28T05:00:00Z'); // 08:30 Tehran, 21:00 (27th) Los Angeles
    const tehran = await newUser('Asia/Tehran');
    const la = await newUser('America/Los_Angeles');
    const results = [];
    for (const user of [tehran, la]) {
      const habit = await newHabit(user.id, '2026-11-01');
      await record(user.id, habit, '2026-11-01', '2026-11-26');
      results.push(await metrics(user.id, habit.id, {}, instant));
    }
    const [t, l] = results;
    expect(t).toMatchObject({ today: '2026-11-28', currentStreak: { length: 0 } });
    expect(t!.longestStreak.length).toBe(26);
    expect(l).toMatchObject({ today: '2026-11-27', currentStreak: { length: 26 } });
    expect(l!.completion).toMatchObject({ missed: 0, open: 1 });
  });

  it('vacations (pauses of all habits) neither break nor extend a streak', async () => {
    const user = await newUser();
    const habit = await newHabit(user.id, '2026-11-01');
    await record(user.id, habit, '2026-11-01', '2026-11-19');
    await db.habitPause.create({
      data: {
        userId: user.id,
        habitId: null,
        startsOn: toDbDate('2026-11-20'),
        endsOn: toDbDate('2026-11-23'),
      },
    });
    await record(user.id, habit, '2026-11-24', '2026-11-27');
    const m = await metrics(user.id, habit.id);
    expect(m.currentStreak).toMatchObject({ length: 23, start: '2026-11-01', end: '2026-11-27' });
  });

  it('frequency habits count Solar Hijri months for a Solar Hijri user', async () => {
    const user = await newUser('Asia/Tehran', 'solar_hijri');
    // Mehr 1405 = 2026-09-23..10-22, Aban = 10-23..11-21, Azar = 11-22..12-21.
    const habit = await newHabit(user.id, '2026-09-23', {
      type: 'frequency',
      schedule: { kind: 'times_per_period', period: 'month', timesPerPeriod: 10 },
    });
    await record(user.id, habit, '2026-09-23', '2026-10-02');
    await record(user.id, habit, '2026-10-23', '2026-11-01');
    await record(user.id, habit, '2026-11-22', '2026-11-23');
    const m = await metrics(user.id, habit.id, { from: '2026-09-23', to: TODAY });
    expect(m).toMatchObject({
      unit: 'period',
      currentStreak: { length: 2, start: '2026-09-23', end: '2026-11-21' },
      completion: { completed: 20, missed: 0, open: 1, rate: 1 },
    });
    expect(m.monthly.map((b) => b.start)).toEqual(['2026-09-23', '2026-10-23', '2026-11-22']);
    // Saturday weeks (the user's week start).
    expect(m.weekly[0]!.start).toBe('2026-09-19');
  });

  it('bounds the history it reads and says so; a far window is still answered', async () => {
    const user = await newUser();
    const habit = await newHabit(user.id, '2015-01-01');
    await record(user.id, habit, '2016-01-01', '2016-01-10'); // inside the window, outside the history
    await record(user.id, habit, addDays(TODAY, -9), addDays(TODAY, -1));
    const m = await metrics(user.id, habit.id, { from: '2016-01-01', to: '2016-12-31' });
    expect(m.history).toEqual({
      from: addDays(TODAY, -(METRICS_LIMITS.historyMaxDays - 1)),
      to: TODAY,
      complete: false,
    });
    expect(m.currentStreak).toMatchObject({ length: 9, truncated: false });
    expect(m.completion).toMatchObject({ completed: 10, missed: 356 });
    expect(m.streaks).toEqual([]); // 2016 lies before the history
  });

  it('defaults to the last 365 days; archived habits are readable, deleted and others’ are not', async () => {
    const user = await newUser();
    const habit = await newHabit(user.id, '2026-11-01');
    await record(user.id, habit, '2026-11-01', '2026-11-05');
    const m = await metrics(user.id, habit.id);
    expect(m).toMatchObject({ from: addDays(TODAY, -364), to: TODAY });

    await db.habit.update({
      where: { id: habit.id },
      data: { archivedAt: new Date('2026-11-06T12:00:00Z') }, // 2026-11-06 in Tehran
    });
    const archived = await metrics(user.id, habit.id);
    expect(archived.currentStreak).toMatchObject({ length: 5, end: '2026-11-05' });

    const other = await newUser();
    await expect(metrics(other.id, habit.id)).rejects.toBeInstanceOf(HabitNotFoundError);
    await expect(metrics(user.id, randomUUID())).rejects.toBeInstanceOf(HabitNotFoundError);
    await db.habit.update({ where: { id: habit.id }, data: { deletedAt: new Date() } });
    await expect(metrics(user.id, habit.id)).rejects.toBeInstanceOf(HabitNotFoundError);
  });
});

describe('metrics route (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let repo: HabitRepository;
  const PASSWORD = 'correct horse battery staple';
  const ORIGIN = 'http://localhost:3000';
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `metrics.http.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'fa', timezone: 'Asia/Tehran' })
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
  const habitFor = async (who: Signed, startsOn: string) =>
    (
      await repo.createHabit(who.id, {
        definition: habitDefinitionSchema.parse({
          type: 'binary',
          unit: null,
          schedule: { kind: 'daily' },
          target: null,
          graceDays: 0,
        }),
        name: 'Walk',
        description: null,
        icon: null,
        color: null,
        categoryId: null,
        startsOn,
        endsOn: null,
        preferredTime: null,
        position: 0,
      })
    ).habit;
  const get = (who: Signed | null, path: string) => {
    const req = http().get(`/api/v1${path}`);
    if (who) req.set('Cookie', who.cookie);
    return req;
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}metrics`;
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

  it('requires a session (a GET needs no CSRF token)', async () => {
    const who = await signedUp('auth');
    const habit = await habitFor(who, addDays(localDateAt(new Date(), 'Asia/Tehran'), -5));
    const anonymous = await get(null, `/habits/${habit.id}/metrics`).expect(401);
    expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');
    await get(who, `/habits/${habit.id}/metrics`).expect(200);
  });

  it('a check-in shows up in the streak at once', async () => {
    const who = await signedUp('flow');
    const today = localDateAt(new Date(), 'Asia/Tehran');
    const habit = await habitFor(who, addDays(today, -3));
    for (const localDate of [addDays(today, -1), today]) {
      await http()
        .post(`/api/v1/habits/${habit.id}/check-ins`)
        .set('Cookie', who.cookie)
        .set('Origin', ORIGIN)
        .set('X-CSRF-Token', who.csrf)
        .send({ operationId: randomUUID(), localDate, action: 'set', value: 1 })
        .expect(200);
    }
    const from = addDays(today, -3);
    const res = await get(who, `/habits/${habit.id}/metrics?from=${from}&to=${today}`).expect(200);
    expect(res.body).toMatchObject({
      habitId: habit.id,
      today,
      unit: 'day',
      from,
      to: today,
      currentStreak: { length: 2, start: addDays(today, -1), end: today },
      longestStreak: { length: 2 },
      completion: { completed: 2, missed: 2, rate: 0.5 },
    });
    expect(Array.isArray(res.body.weekly) && Array.isArray(res.body.monthly)).toBe(true);
  });

  it('validates the window onto the error envelope', async () => {
    const who = await signedUp('errors');
    const habit = await habitFor(who, addDays(localDateAt(new Date(), 'Asia/Tehran'), -5));
    for (const query of [
      'from=2026-01-01',
      'from=2024-01-01&to=2025-01-01',
      'from=2026-02-01&to=2026-01-01',
      'from=2026-02-30&to=2026-03-01',
      'from=2026-01-01&to=2026-01-02&extra=1',
    ]) {
      const res = await get(who, `/habits/${habit.id}/metrics?${query}`).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
    expect((await get(who, '/habits/nope/metrics').expect(400)).body.error.code).toBe(
      'VALIDATION_FAILED',
    );
  });

  it('another user’s habit answers 404 like a missing one', async () => {
    const [owner, other] = [await signedUp('owner'), await signedUp('other')];
    const habit = await habitFor(owner, addDays(localDateAt(new Date(), 'Asia/Tehran'), -3));
    const theirs = await get(other, `/habits/${habit.id}/metrics`).expect(404);
    expect(theirs.body.error.code).toBe('NOT_FOUND');
    const missing = await get(other, `/habits/${randomUUID()}/metrics`).expect(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');
    expect(missing.body.error.message).toBe(theirs.body.error.message);
  });
});
