import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { FocusAnalyticsReport, FocusState, Goal, Task } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P5-02, ADR-0050): `GET /focus/analytics` on a real PostgreSQL + Redis —
// the engine fixture seeded as rows (exact numbers), breaks and other users' sessions ignored, a
// block that ran out settled and credited its plan before reading, range validation, sign-in.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const MIN = 60_000;

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('focus analytics (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, timezone = 'UTC') {
    const email = `focusa.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale: 'en', timezone })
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
  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}focusa`;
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

  /** A local Tehran wall time (+03:30, no DST) as an instant. */
  const tehran = (date: string, time: string) => new Date(`${date}T${time}:00+03:30`);

  async function seed(who: Signed, links: { t1: string; t2: string; g1: string; g2: string }) {
    const row = (
      start: [string, string],
      end: [string, string],
      extra: Record<string, unknown> = {},
    ) => ({
      userId: who.id,
      kind: 'focus' as const,
      status: 'completed' as const,
      startedAt: tehran(...start),
      endedAt: tehran(...end),
      plannedMinutes: 25,
      actualSeconds: 1500,
      ...extra,
    });
    await db.focusSession.createMany({
      data: [
        row(['2026-10-05', '09:00'], ['2026-10-05', '09:25'], {
          taskId: links.t1,
          goalId: links.g1,
        }),
        row(['2026-10-05', '10:00'], ['2026-10-05', '10:30'], {
          taskId: links.t1,
          pausedMs: 300_000,
        }),
        row(['2026-10-05', '09:25'], ['2026-10-05', '09:30'], {
          kind: 'short_break',
          plannedMinutes: 5,
          actualSeconds: 300,
        }),
        row(['2026-10-06', '14:00'], ['2026-10-06', '14:10'], {
          status: 'abandoned',
          actualSeconds: 600,
        }),
        row(['2026-10-07', '23:50'], ['2026-10-08', '00:20'], {
          plannedMinutes: 30,
          actualSeconds: 1800,
          goalId: links.g2,
        }),
        row(['2026-10-09', '08:30'], ['2026-10-09', '09:30'], {
          plannedMinutes: 50,
          actualSeconds: 3000,
          taskId: links.t2,
          pausedMs: 600_000,
        }),
        row(['2026-10-02', '10:00'], ['2026-10-02', '10:25']),
        row(['2026-10-04', '23:40'], ['2026-10-05', '00:10'], {
          plannedMinutes: 30,
          actualSeconds: 1800,
        }),
        row(['2026-10-11', '07:00'], ['2026-10-11', '07:45'], {
          plannedMinutes: 45,
          actualSeconds: 2700,
          taskId: links.t2,
        }),
      ],
    });
  }

  const analytics = async (who: Signed, query: string, status = 200) =>
    (await as(who, 'get', `/focus/analytics${query}`).expect(status)).body as FocusAnalyticsReport;

  it('matches the ADR-0050 fixture exactly (Tehran, custom week)', async () => {
    const who = await signedUp('fixture', 'Asia/Tehran');
    const other = await signedUp('fixture-other', 'Asia/Tehran');
    const task = async (title: string) =>
      ((await as(who, 'post', '/tasks').send({ title }).expect(201)).body as Task).id;
    const goal = async (title: string) =>
      (
        (await as(who, 'post', '/goals').send({ title, type: 'professional' }).expect(201))
          .body as Goal
      ).id;
    const links = {
      t1: await task('Essay'),
      t2: await task('Slides'),
      g1: await goal('Publish'),
      g2: await goal('Speak'),
    };
    await seed(who, links);
    // Someone else's focus in the same days never counts.
    await db.focusSession.create({
      data: {
        userId: other.id,
        kind: 'focus',
        status: 'completed',
        startedAt: tehran('2026-10-05', '12:00'),
        endedAt: tehran('2026-10-05', '12:25'),
        plannedMinutes: 25,
        actualSeconds: 1500,
      },
    });
    await as(who, 'put', '/focus/settings')
      .send({
        focusMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        longBreakEvery: 4,
        dailyTargetMinutes: 60,
        autoStartBreaks: true,
        soundEnabled: true,
      })
      .expect(200);

    const r = await analytics(who, '?range=custom&from=2026-10-05&to=2026-10-11');
    expect(r).toMatchObject({
      range: 'custom',
      from: '2026-10-05',
      to: '2026-10-11',
      timeZone: 'Asia/Tehran',
      dayCount: 7,
      focusSeconds: 11_100,
      completedBlocks: 5,
      abandonedBlocks: 1,
      startedBlocks: 6,
      completionPercent: 83,
      plannedSeconds: 12_000,
      completedSeconds: 10_500,
      averageBlockSeconds: 2100,
      dailyAverageSeconds: 1586,
      activeDays: 5,
      target: { dailyTargetMinutes: 60, daysMet: 1, currentStreak: 0, longestStreak: 1 },
      bestDay: { date: '2026-10-05', focusSeconds: 3600 },
      previous: {
        from: '2026-09-28',
        to: '2026-10-04',
        focusSeconds: 2700,
        completedBlocks: 2,
        abandonedBlocks: 0,
      },
      trendPercent: 311,
    });
    expect(r.days.map((d) => d.focusSeconds)).toEqual([3600, 0, 600, 1200, 3000, 0, 2700]);
    // Registered with locale en: weeks start on Monday.
    expect(r.weeks).toEqual([
      { start: '2026-10-05', end: '2026-10-11', focusSeconds: 11_100, completedBlocks: 5 },
    ]);
    expect(r.hours[0]).toBe(1800);
    expect(r.hours[9]).toBe(3000);
    expect(r.hours[23]).toBe(600);
    expect(r.topTasks).toEqual([
      { id: links.t2, title: 'Slides', focusSeconds: 5700, completedBlocks: 2 },
      { id: links.t1, title: 'Essay', focusSeconds: 3000, completedBlocks: 2 },
    ]);
    expect(r.topGoals).toEqual([
      { id: links.g2, title: 'Speak', focusSeconds: 1800, completedBlocks: 1 },
      { id: links.g1, title: 'Publish', focusSeconds: 1500, completedBlocks: 1 },
    ]);
    // The other user sees only their own block.
    const theirs = await analytics(other, '?range=custom&from=2026-10-05&to=2026-10-11');
    expect(theirs.focusSeconds).toBe(1500);
    expect(theirs.topTasks).toEqual([]);
  });

  it('settles a block that ran out before reading and credits exactly its plan', async () => {
    const who = await signedUp('settle');
    const started = (
      await as(who, 'post', '/focus/sessions').send({ plannedMinutes: 25 }).expect(201)
    ).body as FocusState;
    const id = started.active!.id;
    await db.$executeRaw`UPDATE focus_sessions
      SET started_at = started_at - ${40 * MIN} * interval '1 millisecond'
      WHERE id = ${id}::uuid`;
    const r = await analytics(who, '');
    expect(r.range).toBe('7d');
    expect(r.dayCount).toBe(7);
    expect(r.to).toBe(r.today);
    expect(r.focusSeconds).toBe(1500);
    expect(r.completedBlocks).toBe(1);
    const row = await db.focusSession.findUniqueOrThrow({ where: { id } });
    expect(row.status).toBe('completed');
    expect(row.actualSeconds).toBe(1500);
    // The automatic break that followed is not focus time.
    const again = await analytics(who, '?range=30d');
    expect(again.dayCount).toBe(30);
    expect(again.focusSeconds).toBe(1500);
  });

  it('is empty for a new user and validates the range', async () => {
    const who = await signedUp('empty');
    const r = await analytics(who, '?range=90d');
    expect(r).toMatchObject({
      dayCount: 90,
      focusSeconds: 0,
      completionPercent: null,
      averageBlockSeconds: null,
      trendPercent: null,
      bestDay: null,
      topTasks: [],
      topGoals: [],
    });
    expect(r.days).toHaveLength(90);
    for (const q of [
      '?range=1y',
      '?range=custom',
      '?range=custom&from=2026-10-05',
      '?range=custom&from=2026-10-11&to=2026-10-05',
      '?range=custom&from=2025-01-01&to=2026-01-02',
      '?range=7d&from=2026-10-05',
      '?bogus=1',
    ]) {
      const res = await as(who, 'get', `/focus/analytics${q}`).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
    const full = await analytics(who, '?range=custom&from=2025-01-01&to=2026-01-01');
    expect(full.dayCount).toBe(366);
  });

  it('requires a session', async () => {
    await http().get('/api/v1/focus/analytics').expect(401);
  });
});
