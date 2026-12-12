import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { addDays, localDateAt } from '@habit/habit-engine';
import { HABIT_NOTES_MAX_PER_HABIT, habitDefinitionSchema } from '@habit/shared-validation';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { HabitRepository } from '../src/modules/habits/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P3-09, ADR-0037): private habit notes and the activity log through the
// whole API on PostgreSQL + Redis — session, CSRF, validation, error envelope, owner scoping
// (another user's habit or note is a 404), pagination and the per-habit note cap.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

describe('habit notes and activity routes (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let repo: HabitRepository;
  const PASSWORD = 'correct horse battery staple';
  const ORIGIN = 'http://localhost:3000';
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());
  const today = () => localDateAt(new Date(), 'Asia/Tehran');

  async function signedUp(label: string) {
    const email = `detail.http.${label}.${Date.now()}.${++seq}@example.test`;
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
  const habitFor = async (who: Signed, startsOn = addDays(today(), -10)) =>
    (
      await repo.createHabit(who.id, {
        definition: habitDefinitionSchema.parse({
          type: 'binary',
          unit: null,
          schedule: { kind: 'daily' },
          target: null,
          graceDays: 0,
        }),
        name: 'Stretch',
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
  const write = (who: Signed, method: 'post' | 'patch' | 'delete', path: string) => {
    const agent = http();
    return agent[method](`/api/v1${path}`)
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .set('X-CSRF-Token', who.csrf);
  };
  const checkIn = (who: Signed, habitId: string, localDate: string, value = 1) =>
    write(who, 'post', `/habits/${habitId}/check-ins`)
      .send({ operationId: randomUUID(), localDate, action: 'set', value })
      .expect(200);

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}detail`;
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

  it('requires a session, and writes need the CSRF token', async () => {
    const who = await signedUp('auth');
    const habit = await habitFor(who);
    expect((await get(null, `/habits/${habit.id}/notes`).expect(401)).body.error.code).toBe(
      'UNAUTHENTICATED',
    );
    await get(null, `/habits/${habit.id}/activity`).expect(401);
    const noCsrf = await http()
      .post(`/api/v1/habits/${habit.id}/notes`)
      .set('Cookie', who.cookie)
      .set('Origin', ORIGIN)
      .send({ body: 'hello' })
      .expect(403);
    expect(noCsrf.body.error.code).toBe('CSRF_FAILED');
  });

  it('creates, lists, edits and deletes a note', async () => {
    const who = await signedUp('crud');
    const habit = await habitFor(who);
    const day = addDays(today(), -2);
    const created = await write(who, 'post', `/habits/${habit.id}/notes`)
      .send({ body: '  Felt great\r\nafter a walk ', localDate: day })
      .expect(201);
    expect(created.body).toMatchObject({
      habitId: habit.id,
      body: 'Felt great\nafter a walk',
      localDate: day,
      version: 1,
    });
    const general = await write(who, 'post', `/habits/${habit.id}/notes`)
      .send({ body: 'Why I started' })
      .expect(201);
    expect(general.body.localDate).toBeNull();

    const list = await get(who, `/habits/${habit.id}/notes`).expect(200);
    expect(list.body.data.map((n: { id: string }) => n.id)).toEqual([
      general.body.id,
      created.body.id,
    ]);

    const edited = await write(who, 'patch', `/habits/${habit.id}/notes/${created.body.id}`)
      .send({ body: 'Edited', expectedVersion: 1 })
      .expect(200);
    expect(edited.body).toMatchObject({ body: 'Edited', localDate: day, version: 2 });
    // A no-op edit never conflicts and changes nothing.
    const same = await write(who, 'patch', `/habits/${habit.id}/notes/${created.body.id}`)
      .send({ body: 'Edited', expectedVersion: 1 })
      .expect(200);
    expect(same.body.version).toBe(2);
    const stale = await write(who, 'patch', `/habits/${habit.id}/notes/${created.body.id}`)
      .send({ body: 'Other', expectedVersion: 1 })
      .expect(409);
    expect(stale.body.error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: 2 },
    });

    await write(who, 'delete', `/habits/${habit.id}/notes/${created.body.id}`).expect(204);
    await write(who, 'delete', `/habits/${habit.id}/notes/${created.body.id}`).expect(404);
    const after = await get(who, `/habits/${habit.id}/notes`).expect(200);
    expect(after.body.data).toHaveLength(1);
  });

  it('validates notes onto the error envelope and refuses days after today', async () => {
    const who = await signedUp('validation');
    const habit = await habitFor(who);
    for (const body of [
      {},
      { body: '   ' },
      { body: 'x'.repeat(5001) },
      { body: 'ok', localDate: '2026-13-01' },
      { body: 'ok', extra: true },
    ]) {
      const res = await write(who, 'post', `/habits/${habit.id}/notes`).send(body).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
    }
    const future = await write(who, 'post', `/habits/${habit.id}/notes`)
      .send({ body: 'later', localDate: addDays(today(), 1) })
      .expect(422);
    expect(future.body.error).toMatchObject({
      code: 'DATE_IN_FUTURE',
      details: { today: today() },
    });
    const bad = await get(who, `/habits/${habit.id}/notes?cursor=not*a*cursor`).expect(400);
    expect(bad.body.error.code).toBe('INVALID_CURSOR');
    const big = await get(who, `/habits/${habit.id}/notes?limit=500`).expect(400);
    expect(big.body.error.code).toBe('VALIDATION_FAILED');
    const forged = Buffer.from(JSON.stringify({ at: 'x', id: 'y' })).toString('base64url');
    const res = await get(who, `/habits/${habit.id}/activity?cursor=${forged}`).expect(400);
    expect(res.body.error.code).toBe('INVALID_CURSOR');
  });

  it('notes and activity are private: another user gets 404 for the habit and the note', async () => {
    const owner = await signedUp('owner');
    const other = await signedUp('other');
    const habit = await habitFor(owner);
    const note = await write(owner, 'post', `/habits/${habit.id}/notes`)
      .send({ body: 'private' })
      .expect(201);
    const otherHabit = await habitFor(other);

    await get(other, `/habits/${habit.id}/notes`).expect(404);
    await get(other, `/habits/${habit.id}/activity`).expect(404);
    await write(other, 'post', `/habits/${habit.id}/notes`).send({ body: 'x' }).expect(404);
    await write(other, 'patch', `/habits/${habit.id}/notes/${note.body.id}`)
      .send({ body: 'x' })
      .expect(404);
    await write(other, 'delete', `/habits/${habit.id}/notes/${note.body.id}`).expect(404);
    // The note id under the other user's own habit is not found either.
    await write(other, 'patch', `/habits/${otherHabit.id}/notes/${note.body.id}`)
      .send({ body: 'x' })
      .expect(404);
    await get(owner, `/habits/${randomUUID()}/activity`).expect(404);
    const untouched = await db.habitNote.findUniqueOrThrow({ where: { id: note.body.id } });
    expect(untouched.body).toBe('private');
  });

  it('archived habits are read-only; deleted ones are gone', async () => {
    const who = await signedUp('archived');
    const habit = await habitFor(who);
    const note = await write(who, 'post', `/habits/${habit.id}/notes`)
      .send({ body: 'before' })
      .expect(201);
    await write(who, 'post', `/habits/${habit.id}/archive`).expect(200);
    const refused = await write(who, 'post', `/habits/${habit.id}/notes`)
      .send({ body: 'after' })
      .expect(409);
    expect(refused.body.error.code).toBe('HABIT_ARCHIVED');
    await write(who, 'delete', `/habits/${habit.id}/notes/${note.body.id}`).expect(409);
    await get(who, `/habits/${habit.id}/notes`).expect(200);
    await get(who, `/habits/${habit.id}/activity`).expect(200);
    await write(who, 'delete', `/habits/${habit.id}`).expect(204);
    await get(who, `/habits/${habit.id}/notes`).expect(404);
  });

  it('caps the notes of one habit', async () => {
    const who = await signedUp('cap');
    const habit = await habitFor(who);
    await db.habitNote.createMany({
      data: Array.from({ length: HABIT_NOTES_MAX_PER_HABIT }, (_, i) => ({
        userId: who.id,
        habitId: habit.id,
        body: `note ${i}`,
      })),
    });
    const res = await write(who, 'post', `/habits/${habit.id}/notes`)
      .send({ body: 'one more' })
      .expect(409);
    expect(res.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { reason: 'note_limit', limit: HABIT_NOTES_MAX_PER_HABIT },
    });
  });

  it('the activity log merges check-ins, schedule changes and notes, newest first, page by page', async () => {
    const who = await signedUp('activity');
    const habit = await habitFor(who);
    const d1 = addDays(today(), -3);
    const d2 = addDays(today(), -1);
    await checkIn(who, habit.id, d1);
    await checkIn(who, habit.id, d1); // a repeat changes nothing: left out of the log
    await checkIn(who, habit.id, d2);
    await write(who, 'post', `/habits/${habit.id}/schedule-changes`)
      .send({ schedule: { kind: 'weekdays', daysOfWeek: [1, 3, 5] }, target: null, graceDays: 0 })
      .expect(200);
    const note = await write(who, 'post', `/habits/${habit.id}/notes`)
      .send({ body: 'Moved to three days a week', localDate: d2 })
      .expect(201);

    const all = await get(who, `/habits/${habit.id}/activity?limit=100`).expect(200);
    const kinds = all.body.data.map((e: { kind: string }) => e.kind);
    expect(kinds).toEqual([
      'note',
      'schedule_change',
      'check_in',
      'check_in',
      'schedule_change',
      'created',
    ]);
    expect(all.body.data[0]).toMatchObject({
      kind: 'note',
      id: note.body.id,
      localDate: d2,
      body: 'Moved to three days a week',
    });
    expect(all.body.data[2]).toMatchObject({
      kind: 'check_in',
      localDate: d2,
      action: 'set',
      value: 1,
    });
    expect(all.body.data.at(-1)).toMatchObject({ kind: 'created', id: habit.id });
    expect(all.body.page).toMatchObject({ hasMore: false, nextCursor: null });

    // Page by page with limit 2: the same entries, in the same order, no duplicates.
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const path: string = `/habits/${habit.id}/activity?limit=2${cursor ? `&cursor=${cursor}` : ''}`;
      const page = await get(who, path).expect(200);
      ids.push(...page.body.data.map((e: { id: string }) => e.id));
      cursor = page.body.page.nextCursor;
    } while (cursor);
    expect(ids).toEqual(all.body.data.map((e: { id: string }) => e.id));

    // A deleted note leaves the log.
    await write(who, 'delete', `/habits/${habit.id}/notes/${note.body.id}`).expect(204);
    const after = await get(who, `/habits/${habit.id}/activity?limit=100`).expect(200);
    expect(after.body.data.some((e: { id: string }) => e.id === note.body.id)).toBe(false);
  });
});
