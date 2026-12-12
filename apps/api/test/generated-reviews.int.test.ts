import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import { addDays } from '@habit/habit-engine';
import type { GeneratedReview, GeneratedReviewList } from '@habit/shared-types';
import { habitDefinitionSchema } from '@habit/shared-validation';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { HabitRepository } from '../src/modules/habits/index.js';
import { GeneratedReviewsService, ReviewsGenerateHandler } from '../src/modules/reviews/index.js';
import {
  generatedReviewListSchema,
  generatedReviewSchema,
} from '../src/modules/reviews/generated-reviews.schemas.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P6-06, ADR-0060): generated weekly and monthly reviews on a real
// PostgreSQL + Redis. The job runs at controlled instants: a review appears only once the user's
// own local period has closed (due at local 00:30 of the day after) — Asia/Tehran (Solar Hijri,
// Saturday weeks), America/Los_Angeles (Gregorian, Monday weeks, across the DST change) and UTC.
// Also: idempotency, catch-up limits, a settings change, retention, cross-user isolation, the
// read API with names resolved at read time, the export and the account cascade.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const at = (iso: string) => new Date(iso);

describe('generated reviews (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let repo: HabitRepository;
  let service: GeneratedReviewsService;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `203.0.113.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, locale: 'en' | 'fa', timezone: string, created: string) {
    const email = `genrev.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale, timezone })
      .expect(202);
    const res = await http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD })
      .expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    // The account "was created" at `created`, so periods before it are never generated.
    const { id } = await db.user.update({
      where: { email },
      data: { createdAt: at(created) },
      select: { id: true },
    });
    return { id, cookie, csrf: res.body.csrfToken as string };
  }
  type Signed = Awaited<ReturnType<typeof signedUp>>;

  /** A daily habit from `startsOn`, done on `done`. */
  async function habitWith(who: Signed, name: string, startsOn: string, done: string[]) {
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
    if (done.length > 0) {
      await db.habitOccurrence.createMany({
        data: done.map((d) => ({
          userId: who.id,
          habitId: habit.id,
          habitType: 'binary' as const,
          localDate: new Date(`${d}T00:00:00Z`),
          value: 1,
        })),
      });
    }
    return habit;
  }

  const get = (who: Signed, path: string) => http().get(`/api/v1${path}`).set('Cookie', who.cookie);
  const rows = (who: Signed) =>
    db.generatedReview.findMany({
      where: { userId: who.id },
      orderBy: [{ kind: 'asc' }, { periodStart: 'asc' }],
    });
  const periods = async (who: Signed, kind: 'weekly' | 'monthly') =>
    (await rows(who))
      .filter((r) => r.kind === kind)
      .map(
        (r) =>
          `${r.periodStart.toISOString().slice(0, 10)}..${r.periodEnd.toISOString().slice(0, 10)}`,
      );
  const generate = (who: Signed, now: string) => service.generateForUser(who.id, { now: at(now) });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}genreviews`;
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
    service = app.get(GeneratedReviewsService);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
  });

  it('requires a session', async () => {
    await http().get('/api/v1/reviews/generated').expect(401);
  });

  it('Asia/Tehran: the Saturday week and the Solar Hijri month appear only after local 00:30', async () => {
    // Created on Saturday 2026-03-07 (16 Esfand 1404), 03:30 in Tehran.
    const who = await signedUp('tehran', 'fa', 'Asia/Tehran', '2026-03-07T00:00:00Z');
    const habit = await habitWith(who, 'Read', '2026-03-07', [
      '2026-03-07',
      '2026-03-08',
      '2026-03-09',
      '2026-03-10',
      '2026-03-11',
      '2026-03-12',
      '2026-03-13',
    ]);
    // Friday 2026-03-13 ends at 2026-03-13T20:30Z; the week is due at 00:30 Saturday = 21:00Z.
    expect(await generate(who, '2026-03-13T20:59:00Z')).toBe(0);
    expect(await rows(who)).toHaveLength(0);
    expect(await generate(who, '2026-03-13T21:00:00Z')).toBe(1);
    expect(await periods(who, 'weekly')).toEqual(['2026-03-07..2026-03-13']);
    // Idempotent: the next hourly runs write nothing.
    expect(await generate(who, '2026-03-13T21:40:00Z')).toBe(0);
    expect(await generate(who, '2026-03-14T05:40:00Z')).toBe(0);
    expect(await rows(who)).toHaveLength(1);

    // Esfand 1404 ends on Friday 2026-03-20 (Nowruz is 2026-03-21): due 2026-03-20T21:00Z.
    expect(await generate(who, '2026-03-20T20:40:00Z')).toBe(0);
    expect(await generate(who, '2026-03-20T21:40:00Z')).toBe(2);
    expect(await periods(who, 'monthly')).toEqual(['2026-02-20..2026-03-20']);
    expect(await periods(who, 'weekly')).toEqual([
      '2026-03-07..2026-03-13',
      '2026-03-14..2026-03-20',
    ]);

    const [first] = await rows(who);
    expect(first).toMatchObject({
      kind: 'monthly',
      status: 'generated',
      timeZone: 'Asia/Tehran',
      weekStart: 'saturday',
      calendar: 'solar_hijri',
      rulesVersion: 1,
    });

    // P8-04 (ADR-0070): each run raised one `reports` notification per kind for its newest
    // generated period (de-duplicated per period), linking to the reviews page.
    const notes = await db.notification.findMany({ where: { userId: who.id } });
    expect(notes.map((n) => n.dedupeKey)).toEqual(
      expect.arrayContaining(['review:weekly:2026-03-07', 'review:monthly:2026-02-20']),
    );
    expect(new Set(notes.map((n) => n.dedupeKey)).size).toBe(notes.length);
    for (const n of notes) expect(n).toMatchObject({ category: 'reports', link: '/reviews' });
    // The read API: newest period first, names resolved at read time.
    const list = (await get(who, '/reviews/generated?kind=weekly').expect(200))
      .body as GeneratedReviewList;
    generatedReviewListSchema.parse(list);
    expect(list.items.map((r) => r.periodStart)).toEqual(['2026-03-14', '2026-03-07']);
    const week = list.items[1]!;
    expect(week.payload.achievements.habits).toEqual([
      { habitId: habit.id, completed: 7, missed: 0, rate: 1 },
    ]);
    expect(week.payload.consistency.completionRate).toBe(1);
    expect(week.names.habits).toEqual([{ id: habit.id, name: 'Read' }]);
    // The later week (nothing done) is a challenge with a next action for the habit.
    expect(list.items[0]!.payload.challenges.habits[0]).toMatchObject({
      habitId: habit.id,
      rate: 0,
    });
    expect(list.items[0]!.payload.nextActions[0]).toMatchObject({
      type: 'review_habit',
      habitId: habit.id,
    });

    // A deleted habit reads as a null name; the stored payload is unchanged.
    await db.habit.update({ where: { id: habit.id }, data: { deletedAt: new Date() } });
    const one = (await get(who, `/reviews/generated/${week.id}`).expect(200))
      .body as GeneratedReview;
    generatedReviewSchema.parse(one);
    expect(one.names.habits).toEqual([{ id: habit.id, name: null }]);
    expect(one.payload).toEqual(week.payload);
  });

  it('America/Los_Angeles: Monday weeks across the DST change, Gregorian months', async () => {
    // Created Monday 2026-03-02 04:00 PST. DST starts Sunday 2026-03-08.
    const who = await signedUp('la', 'en', 'America/Los_Angeles', '2026-03-02T12:00:00Z');
    // The week 2026-03-02 … 03-08 ends at 03-09 00:00 PDT; due at 00:30 PDT = 07:30Z (not 08:30Z).
    expect(await generate(who, '2026-03-09T07:29:00Z')).toBe(0);
    expect(await generate(who, '2026-03-09T07:30:00Z')).toBe(1);
    expect(await periods(who, 'weekly')).toEqual(['2026-03-02..2026-03-08']);
    const [row] = await rows(who);
    // Nothing tracked: an empty review is still stored (and shown as such).
    expect(row).toMatchObject({ status: 'empty', weekStart: 'monday', calendar: 'gregorian' });
    // The Tehran-style Saturday close does not apply here: Saturday 03-14 runs write nothing.
    expect(await generate(who, '2026-03-14T21:40:00Z')).toBe(0);
    // March closes at 2026-04-01 00:00 PDT: due 07:30Z.
    expect(await generate(who, '2026-04-01T07:20:00Z')).toBe(3);
    expect(await periods(who, 'monthly')).toEqual([]);
    expect(await generate(who, '2026-04-01T07:40:00Z')).toBe(1);
    expect(await periods(who, 'monthly')).toEqual(['2026-03-01..2026-03-31']);
  });

  it('UTC: catch-up is bounded (4 weeks, 2 months) and never goes back', async () => {
    const who = await signedUp('utc', 'en', 'UTC', '2025-11-01T00:00:00Z');
    expect(await generate(who, '2026-03-16T00:29:00Z')).toBe(6);
    expect(await periods(who, 'weekly')).toEqual([
      '2026-02-09..2026-02-15',
      '2026-02-16..2026-02-22',
      '2026-02-23..2026-03-01',
      '2026-03-02..2026-03-08',
    ]);
    expect(await periods(who, 'monthly')).toEqual([
      '2026-01-01..2026-01-31',
      '2026-02-01..2026-02-28',
    ]);
    // 00:30 on Monday: the week to Sunday 03-15 is due.
    expect(await generate(who, '2026-03-16T00:30:00Z')).toBe(1);
    expect((await periods(who, 'weekly')).at(-1)).toBe('2026-03-09..2026-03-15');
    expect(await rows(who)).toHaveLength(7);
  });

  it('a week start change keeps old rows and never overlaps them', async () => {
    const who = await signedUp('switch', 'en', 'UTC', '2026-03-09T00:00:00Z');
    expect(await generate(who, '2026-03-16T01:00:00Z')).toBe(1);
    await db.userPreference.update({ where: { userId: who.id }, data: { weekStart: 'saturday' } });
    // The Saturday week 03-14 … 03-20 overlaps the stored Monday week: skipped.
    expect(await generate(who, '2026-03-21T01:00:00Z')).toBe(0);
    expect(await generate(who, '2026-03-28T01:00:00Z')).toBe(1);
    const stored = await rows(who);
    expect(stored.map((r) => [r.weekStart, r.periodStart.toISOString().slice(0, 10)])).toEqual([
      ['monday', '2026-03-09'],
      ['saturday', '2026-03-21'],
    ]);
  });

  it('retention keeps the newest 104 weekly rows per user', async () => {
    const who = await signedUp('keep', 'en', 'UTC', '2026-03-09T00:00:00Z');
    // 104 older Monday weeks stored before (directly), ending 2026-03-08.
    await db.generatedReview.createMany({
      data: Array.from({ length: 104 }, (_, i) => {
        const start = addDays('2026-03-02', -7 * i);
        return {
          userId: who.id,
          kind: 'weekly',
          status: 'empty',
          periodStart: new Date(`${start}T00:00:00Z`),
          periodEnd: new Date(`${addDays(start, 6)}T00:00:00Z`),
          timeZone: 'UTC',
          weekStart: 'monday' as const,
          calendar: 'gregorian' as const,
          rulesVersion: 1,
          payload: {},
        };
      }),
    });
    expect(await generate(who, '2026-03-16T01:00:00Z')).toBe(1);
    const weekly = await periods(who, 'weekly');
    expect(weekly).toHaveLength(104);
    expect(weekly.at(-1)).toBe('2026-03-09..2026-03-15');
    expect(weekly[0]).toBe(
      `${addDays('2026-03-02', -7 * 102)}..${addDays('2026-03-02', -7 * 102 + 6)}`,
    );
  });

  it('rows are the owner’s only; the handler runs over every user; export and cascade', async () => {
    const who = await signedUp('owner', 'en', 'UTC', '2026-03-09T00:00:00Z');
    const other = await signedUp('other', 'en', 'UTC', '2026-03-09T00:00:00Z');
    const result = await new ReviewsGenerateHandler(service).run(at('2026-03-16T00:40:00Z'));
    expect(result.failed).toBe(0);
    expect(await rows(who)).toHaveLength(1);
    expect(await rows(other)).toHaveLength(1);
    const mine = (await get(who, '/reviews/generated').expect(200)).body as GeneratedReviewList;
    expect(mine.items).toHaveLength(1);
    const id = mine.items[0]!.id;
    expect((await get(other, `/reviews/generated/${id}`)).status).toBe(404);
    expect((await get(other, '/reviews/generated/not-a-uuid')).status).toBe(400);
    expect((await get(other, '/reviews/generated?kind=daily')).status).toBe(400);
    const theirs = (await get(other, '/reviews/generated').expect(200)).body as GeneratedReviewList;
    expect(theirs.items.map((r) => r.id)).not.toContain(id);

    const exported = await http()
      .post('/api/v1/account/export')
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', who.csrf)
      .send()
      .expect(200);
    const section = exported.body.sections.reviews as { generatedReviews: GeneratedReview[] };
    expect(section.generatedReviews.map((r) => r.id)).toEqual([id]);

    await db.user.delete({ where: { id: who.id } });
    expect(await db.generatedReview.count({ where: { userId: who.id } })).toBe(0);
    // The database refuses a period that is not a whole week.
    await expect(
      db.generatedReview.create({
        data: {
          userId: other.id,
          kind: 'weekly',
          status: 'empty',
          periodStart: new Date('2030-01-01T00:00:00Z'),
          periodEnd: new Date('2030-01-03T00:00:00Z'),
          timeZone: 'UTC',
          weekStart: 'monday',
          calendar: 'gregorian',
          rulesVersion: 1,
          payload: {},
        },
      }),
    ).rejects.toThrow();
  });
});
