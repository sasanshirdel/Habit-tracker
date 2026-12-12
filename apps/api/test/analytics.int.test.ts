import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { addDays, localDateAt } from '@habit/habit-engine';
import {
  ANALYTICS_METRIC_IDS,
  type AnalyticsMetricsResponse,
  type AnalyticsPeriodValue,
} from '@habit/shared-types';
import { habitDefinitionSchema } from '@habit/shared-validation';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { HabitRepository } from '../src/modules/habits/index.js';
import { AnalyticsRecomputeHandler, AnalyticsService } from '../src/modules/analytics/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P6-01, ADR-0055): the metric registry on a real PostgreSQL + Redis —
// nightly materialisation served as snapshots, a correction marking them stale by trigger (read
// live meanwhile) and the sweep recomputing them, per-user isolation, validation, sign-in, and the
// snapshots dropped when the user's time zone changes.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';

describe('analytics (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let repo: HabitRepository;
  let analytics: AnalyticsService;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());
  const today = () => localDateAt(new Date(), 'UTC');

  async function signedUp(label: string) {
    const email = `analytics.${label}.${Date.now()}.${++seq}@example.test`;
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
  const checkIn = (who: Signed, habitId: string, localDate: string, value = 1) =>
    http()
      .post(`/api/v1/habits/${habitId}/check-ins`)
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', who.csrf)
      .send({ operationId: randomUUID(), localDate, action: 'set', value })
      .expect(200);
  const get = (who: Signed | null, path: string) => {
    const req = http().get(`/api/v1${path}`);
    if (who) req.set('Cookie', who.cookie);
    return req;
  };
  const metrics = async (who: Signed, query: string) =>
    (await get(who, `/analytics/metrics?${query}`).expect(200)).body as AnalyticsMetricsResponse;
  const period = (res: AnalyticsMetricsResponse, id: string, start: string) =>
    res.metrics.find((m) => m.id === id)!.periods.find((p) => p.start === start) as
      AnalyticsPeriodValue | undefined;
  const staleRows = (userId: string) =>
    db.analyticsSnapshot.count({ where: { userId, staleAt: { not: null } } });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}analytics`;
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
    analytics = app.get(AnalyticsService);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
  });

  it('requires a session; definitions list every registry metric', async () => {
    const anonymous = await get(null, '/analytics/definitions').expect(401);
    expect(anonymous.body.error.code).toBe('UNAUTHENTICATED');
    await get(null, '/analytics/metrics').expect(401);
    const who = await signedUp('defs');
    const res = await get(who, '/analytics/definitions').expect(200);
    expect(res.body.metrics.map((m: { id: string }) => m.id)).toEqual([...ANALYTICS_METRIC_IDS]);
    expect(res.body.metrics[0]).toMatchObject({
      id: 'habits.active',
      family: 'habits',
      version: 1,
      unit: 'count',
      labelKey: 'analytics.metrics.habits.active',
    });
  });

  it('validates the query', async () => {
    const who = await signedUp('validation');
    for (const query of [
      'ids=habits.nope',
      'period=year',
      `from=${today()}`,
      `from=2025-01-01&to=2026-06-30`,
      `from=${today()}&to=${addDays(today(), -1)}`,
      'period=day&ids=habits.heatmap',
      'extra=1',
    ]) {
      const res = await get(who, `/analytics/metrics?${query}`).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
  });

  it('nightly snapshots are served; a correction marks them stale (read live) until the sweep recomputes them', async () => {
    const who = await signedUp('flow');
    const t = today();
    const habit = await habitFor(who, addDays(t, -20));
    for (let d = -10; d <= -2; d += 1) await checkIn(who, habit.id, addDays(t, d));

    const written = await analytics.materialise(who.id);
    expect(written).toBeGreaterThan(0);
    const from = addDays(t, -5);
    const query = `period=day&ids=habits.completed,habits.missed,habits.completion_rate&from=${from}&to=${t}`;
    const first = await metrics(who, query);
    expect(first).toMatchObject({ granularity: 'day', today: t, timeZone: 'UTC' });
    const sources = first.metrics[0]!.periods.map((p) => [p.start, p.source]);
    expect(sources).toEqual([
      ...[-5, -4, -3, -2, -1].map((d) => [addDays(t, d), 'snapshot']),
      [t, 'live'],
    ]);
    expect(period(first, 'habits.completed', addDays(t, -2))?.value).toBe(1);
    expect(period(first, 'habits.missed', addDays(t, -1))).toMatchObject({
      value: 1,
      closed: true,
      source: 'snapshot',
    });
    expect(period(first, 'habits.completion_rate', addDays(t, -1))?.value).toBe(0);

    // Correction: a late check-in for yesterday. The trigger marks every snapshot ending on or
    // after yesterday stale; the read computes those periods live in the meantime.
    expect(await staleRows(who.id)).toBe(0);
    await checkIn(who, habit.id, addDays(t, -1));
    expect(await staleRows(who.id)).toBeGreaterThan(0);
    const marked = await db.analyticsSnapshot.findMany({
      where: { userId: who.id, staleAt: { not: null } },
      select: { periodEnd: true },
    });
    for (const row of marked) {
      expect(row.periodEnd.toISOString().slice(0, 10) >= addDays(t, -1)).toBe(true);
    }
    const during = await metrics(who, query);
    expect(period(during, 'habits.completed', addDays(t, -1))).toMatchObject({
      value: 1,
      source: 'live',
    });
    expect(period(during, 'habits.missed', addDays(t, -1))?.value).toBe(0);
    expect(period(during, 'habits.completed', addDays(t, -2))?.source).toBe('snapshot');

    // The sweep (the job's handler) recomputes stale snapshots; reads are snapshots again.
    await new AnalyticsRecomputeHandler(analytics).handle();
    expect(await staleRows(who.id)).toBe(0);
    const after = await metrics(who, query);
    expect(period(after, 'habits.completed', addDays(t, -1))).toMatchObject({
      value: 1,
      source: 'snapshot',
    });
    expect(after.metrics[0]!.periods.map((p) => p.value)).toEqual(
      during.metrics[0]!.periods.map((p) => p.value),
    );

    // Idempotent: materialising again rewrites the same values.
    await analytics.materialise(who.id);
    const again = await metrics(who, query);
    expect(again.metrics.map((m) => m.periods.map((p) => p.value))).toEqual(
      after.metrics.map((m) => m.periods.map((p) => p.value)),
    );
  });

  it('aggregates are per user: values, snapshots and stale marks never cross users', async () => {
    const a = await signedUp('iso-a');
    const b = await signedUp('iso-b');
    const t = today();
    const habit = await habitFor(a, addDays(t, -9));
    for (let d = -9; d <= -1; d += 1) await checkIn(a, habit.id, addDays(t, d));
    await analytics.materialise(a.id);
    await analytics.materialise(b.id);

    const query = `period=week&ids=habits.active,habits.completed&from=${addDays(t, -7)}&to=${t}`;
    const ofA = await metrics(a, query);
    const ofB = await metrics(b, query);
    const total = (res: AnalyticsMetricsResponse, id: string) =>
      res.metrics.find((m) => m.id === id)!.periods.reduce((s, p) => s + (p.value as number), 0);
    expect(total(ofA, 'habits.completed')).toBeGreaterThan(0);
    expect(total(ofB, 'habits.completed')).toBe(0);
    expect(total(ofB, 'habits.active')).toBe(0);

    // A's correction marks only A's snapshots.
    await db.analyticsSnapshot.updateMany({
      where: { userId: { in: [a.id, b.id] } },
      data: { staleAt: null },
    });
    // A real change (done → not done); re-sending the same value changes no row.
    await checkIn(a, habit.id, addDays(t, -8), 0);
    expect(await staleRows(a.id)).toBeGreaterThan(0);
    expect(await staleRows(b.id)).toBe(0);
    expect(await analytics.recomputeStale(b.id)).toBe(0);
  });

  it('a new time zone drops the user’s snapshots; deleting the user cascades', async () => {
    const who = await signedUp('prefs');
    const t = today();
    const habit = await habitFor(who, addDays(t, -3));
    await checkIn(who, habit.id, addDays(t, -2));
    await analytics.materialise(who.id);
    expect(await db.analyticsSnapshot.count({ where: { userId: who.id } })).toBeGreaterThan(0);
    await db.userPreference.update({
      where: { userId: who.id },
      data: { timezone: 'Asia/Tehran' },
    });
    expect(await db.analyticsSnapshot.count({ where: { userId: who.id } })).toBe(0);
    await analytics.materialise(who.id);
    await db.user.delete({ where: { id: who.id } });
    expect(await db.analyticsSnapshot.count({ where: { userId: who.id } })).toBe(0);
  });
});
