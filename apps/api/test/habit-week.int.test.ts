import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { addDays, localDateAt } from '@habit/habit-engine';
import { habitDefinitionSchema, type HabitDefinitionInput } from '@habit/shared-validation';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import {
  HabitCheckInService,
  HabitMetricsService,
  HabitRepository,
  HabitWeekService,
  toDbDate,
} from '../src/modules/habits/index.js';
import { assignPlan } from './integration/plans.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P3-07, ADR-0035): the weekly matrix read on real PostgreSQL — the same
// statuses and streaks as the per-habit routes, the user's week start and calendar, filters,
// owner scoping, a bounded number of queries — and the HTTP route through the whole API.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

/** 08:00 UTC on 2026-11-28 = 11:30 in Tehran (a Saturday). */
const NOW = new Date('Sat 2026-11-28 11:30 AM (UTC+03:30)');
const TODAY = '2026-11-28';

type Definition = Partial<HabitDefinitionInput>;

describe('weekly matrix read (real PostgreSQL)', () => {
  let db: PrismaClient;
  let repo: HabitRepository;
  let weeks: HabitWeekService;
  let checkIns: HabitCheckInService;
  let metrics: HabitMetricsService;
  let seq = 0;

  const newUser = async (calendar: 'gregorian' | 'solar_hijri' = 'gregorian') => {
    const user = await db.user.create({
      data: { email: `week.${Date.now()}.${++seq}@example.test` },
    });
    await db.userPreference.create({
      data: {
        userId: user.id,
        locale: calendar === 'solar_hijri' ? 'fa' : 'en',
        timezone: 'Asia/Tehran',
        weekStart: calendar === 'solar_hijri' ? 'saturday' : 'monday',
        calendar,
      },
    });
    return user;
  };
  const newHabit = async (
    userId: string,
    name: string,
    startsOn: string,
    over: Definition = {},
    extra: { position?: number; categoryId?: string | null } = {},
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
        name,
        description: null,
        icon: null,
        color: null,
        categoryId: extra.categoryId ?? null,
        startsOn,
        endsOn: null,
        preferredTime: null,
        position: extra.position ?? seq,
      })
    ).habit;
  const record = async (
    userId: string,
    habit: { id: string; type: string },
    dates: string[],
    value: number | null = 1,
  ) =>
    db.habitOccurrence.createMany({
      data: dates.map((d) => ({
        userId,
        habitId: habit.id,
        habitType: habit.type as never,
        localDate: toDbDate(d),
        value,
        skipped: value === null,
      })),
    });

  beforeAll(() => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
    const prisma = db as unknown as PrismaService;
    repo = new HabitRepository(prisma);
    weeks = new HabitWeekService(prisma);
    checkIns = new HabitCheckInService(prisma);
    metrics = new HabitMetricsService(prisma);
  });

  afterAll(async () => {
    await db?.$disconnect();
  });

  it('gives each active habit the same statuses and streaks as the per-habit reads', async () => {
    const user = await newUser();
    const read = await newHabit(user.id, 'Read', '2026-11-01', {}, { position: 0 });
    const water = await newHabit(
      user.id,
      'Water',
      '2026-11-10',
      { type: 'numeric', unit: 'glasses', target: { comparison: 'at_least', value: 8 } },
      { position: 1 },
    );
    const gym = await newHabit(
      user.id,
      'Gym',
      '2026-11-01',
      {
        type: 'frequency',
        schedule: { kind: 'times_per_period', period: 'week', timesPerPeriod: 3 },
      },
      { position: 2 },
    );
    await record(user.id, read, ['2026-11-23', '2026-11-24', '2026-11-26', '2026-11-27']);
    await record(user.id, read, ['2026-11-25'], null); // skipped
    await record(user.id, water, ['2026-11-23'], 9);
    await record(user.id, water, ['2026-11-24'], 4);
    await record(user.id, gym, ['2026-11-23', '2026-11-25']);

    const week = await weeks.week(user.id, {}, { now: NOW });
    expect(week).toMatchObject({
      today: TODAY,
      from: '2026-11-23', // Monday weeks
      to: '2026-11-29',
      weekStart: 'monday',
      calendar: 'gregorian',
      recentFrom: addDays(TODAY, -29),
      recentTo: TODAY,
      truncated: false,
    });
    expect(week.habits.map((r) => r.habit.name)).toEqual(['Read', 'Water', 'Gym']);
    for (const row of week.habits) {
      const statuses = await checkIns.statuses(
        user.id,
        row.habit.id,
        { from: week.from, to: week.to },
        { now: NOW },
      );
      expect(row.days).toEqual(statuses.days);
      expect(row.periods).toEqual(statuses.periods);
      const m = await metrics.metrics(
        user.id,
        row.habit.id,
        { from: week.recentFrom, to: week.recentTo },
        { now: NOW },
      );
      expect(row.currentStreak).toEqual(m.currentStreak);
      expect(row.longestStreak).toEqual(m.longestStreak);
      expect(row.recent).toEqual(m.completion);
      expect(row.days).toHaveLength(7);
      expect(row.recordVersions).toHaveLength(7);
      expect(row.versions.map((v) => v.id)).toContain(row.currentVersionId);
    }
    const [readRow, waterRow, gymRow] = week.habits;
    expect(readRow!.days.map((d) => d.status)).toEqual([
      'completed',
      'completed',
      'skipped',
      'completed',
      'completed',
      'due',
      'due',
    ]);
    expect(readRow!.recordVersions).toEqual([1, 1, 1, 1, 1, null, null]);
    expect(waterRow!.days[1]).toMatchObject({ status: 'missed', progress: { partial: true } });
    expect(gymRow!.periods).toEqual([
      expect.objectContaining({ kind: 'week', completed: 2, target: 3, status: 'in_progress' }),
    ]);
    // Read: 6 scheduled (skip excluded), 4 completed. Water: 7 scheduled, 1 completed.
    // Gym: weekly period ends in the week, target 3, 2 completed.
    expect(week.summary).toEqual({ scheduled: 16, completed: 7, rate: 7 / 16 });
  });

  it('any date selects its whole week; Solar Hijri users get Saturday weeks', async () => {
    const user = await newUser('solar_hijri');
    await newHabit(user.id, 'Read', '2026-11-01');
    const week = await weeks.week(user.id, { start: '2026-11-18' }, { now: NOW });
    expect(week).toMatchObject({
      from: '2026-11-14',
      to: '2026-11-20',
      weekStart: 'saturday',
      calendar: 'solar_hijri',
    });
    expect(week.habits[0]!.days.map((d) => d.timing)).toEqual(Array(7).fill('past'));
    const future = await weeks.week(user.id, { start: '2026-12-05' }, { now: NOW });
    expect(future.habits[0]!.days.every((d) => d.timing === 'future')).toBe(true);
  });

  it('lists only the user’s active habits, filtered by category', async () => {
    const user = await newUser();
    const other = await newUser();
    const category = await db.habitCategory.create({
      data: { userId: user.id, name: 'Health', position: 0 },
    });
    await newHabit(user.id, 'Walk', '2026-11-01', {}, { categoryId: category.id });
    await newHabit(user.id, 'Read', '2026-11-01');
    const archived = await newHabit(user.id, 'Old', '2026-11-01');
    await db.habit.update({ where: { id: archived.id }, data: { archivedAt: new Date() } });
    const deleted = await newHabit(user.id, 'Gone', '2026-11-01');
    await db.habit.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } });
    await newHabit(other.id, 'Theirs', '2026-11-01');

    const names = async (query: Parameters<HabitWeekService['week']>[1], who = user.id) =>
      (await weeks.week(who, query, { now: NOW })).habits.map((r) => r.habit.name);
    expect(await names({})).toEqual(['Walk', 'Read']);
    expect(await names({ categoryId: category.id })).toEqual(['Walk']);
    expect(await names({ categoryId: 'none' })).toEqual(['Read']);
    expect(await names({ categoryId: randomUUID() })).toEqual([]);
    // Another user's category id filters nothing in: it is not theirs.
    expect(await names({ categoryId: category.id }, other.id)).toEqual([]);
    expect(await names({}, other.id)).toEqual(['Theirs']);
  });

  it('answers 40 habits with a bounded number of queries', async () => {
    const user = await newUser();
    // 40 active habits is above the free limit (ADR-0075): the user is on pro.
    await assignPlan(db, user.id);
    for (let i = 0; i < 40; i++) {
      const habit = await newHabit(user.id, `Habit ${i + 1}`, '2026-10-01', {}, { position: i });
      await record(user.id, habit, [addDays(TODAY, -1), addDays(TODAY, -2)]);
    }
    const queries: string[] = [];
    const counting = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl }),
      log: [{ emit: 'event', level: 'query' }],
    });
    counting.$on('query' as never, (event: { query: string }) => queries.push(event.query));
    try {
      const service = new HabitWeekService(counting as unknown as PrismaService);
      const started = performance.now();
      const week = await service.week(user.id, {}, { now: NOW });
      const elapsed = performance.now() - started;
      expect(week.habits).toHaveLength(40);
      expect(week.habits.every((r) => r.currentStreak.length === 2)).toBe(true);
      const reads = queries.filter((q) => /^\s*SELECT/i.test(q));
      // preferences, habits, versions, pauses, records — whatever the number of habits.
      expect(reads.length).toBeGreaterThanOrEqual(5);
      expect(reads.length).toBeLessThanOrEqual(5);
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      await counting.$disconnect();
    }
  });
});

describe('weekly matrix route (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  const PASSWORD = 'correct horse battery staple';
  const ORIGIN = 'http://localhost:3000';
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string) {
    const email = `week.http.${label}.${Date.now()}.${++seq}@example.test`;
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
    return { cookie, csrf: res.body.csrfToken as string };
  }
  type Signed = Awaited<ReturnType<typeof signedUp>>;
  const get = (who: Signed | null, path: string) => {
    const req = http().get(`/api/v1${path}`);
    if (who) req.set('Cookie', who.cookie);
    return req;
  };
  const post = (who: Signed, path: string, body: unknown) =>
    http()
      .post(`/api/v1${path}`)
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', who.csrf)
      .send(body as object);

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}week`;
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

  it('requires a session; create → check in → the week shows it', async () => {
    expect((await get(null, '/habits/week').expect(401)).body.error.code).toBe('UNAUTHENTICATED');
    const who = await signedUp('flow');
    const empty = await get(who, '/habits/week').expect(200);
    expect(empty.body).toMatchObject({ habits: [], summary: { rate: null }, truncated: false });

    const today = localDateAt(new Date(), 'Asia/Tehran');
    const created = await post(who, '/habits', {
      name: 'Stretch',
      type: 'binary',
      schedule: { kind: 'daily' },
      startsOn: addDays(today, -7),
    }).expect(201);
    const habitId = created.body.habit.id as string;
    await post(who, `/habits/${habitId}/check-ins`, {
      operationId: randomUUID(),
      localDate: today,
      action: 'set',
      value: 1,
    }).expect(200);

    const res = await get(who, `/habits/week?start=${today}`).expect(200);
    expect(res.body.from <= today && today <= res.body.to).toBe(true);
    const [row] = res.body.habits;
    expect(row.habit.id).toBe(habitId);
    const index = row.days.findIndex((d: { date: string }) => d.date === today);
    expect(row.days[index]).toMatchObject({ status: 'completed', timing: 'today' });
    expect(row.recordVersions[index]).toBe(1);
    expect(row.currentStreak.length).toBe(1);
  });

  it('validates the query onto the error envelope', async () => {
    const who = await signedUp('errors');
    for (const query of ['start=2026-02-30', 'start=1999-12-31', 'categoryId=x', 'extra=1']) {
      const res = await get(who, `/habits/week?${query}`).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('never shows another user’s habits, even with their category id', async () => {
    const [owner, other] = [await signedUp('owner'), await signedUp('other')];
    const category = await post(owner, '/habit-categories', { name: 'Mind' }).expect(201);
    await post(owner, '/habits', {
      name: 'Meditate',
      type: 'binary',
      schedule: { kind: 'daily' },
      categoryId: category.body.id,
    }).expect(201);
    expect((await get(owner, '/habits/week').expect(200)).body.habits).toHaveLength(1);
    const theirs = await get(other, `/habits/week?categoryId=${category.body.id}`).expect(200);
    expect(theirs.body.habits).toEqual([]);
    expect((await get(other, '/habits/week').expect(200)).body.habits).toEqual([]);
  });
});
