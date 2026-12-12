import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { FocusSessionList, FocusSettings, FocusState, Goal, Task } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P5-01, ADR-0049): focus sessions through the whole app on a real
// PostgreSQL + Redis — server-timed segments (time is simulated by moving `started_at` back, the
// way a sleeping tab experiences it), settle at the natural end with the plan credited and the
// automatic break, pause/resume/extend/complete/abandon, one active segment per user (also under
// concurrency), the long break of the cycle, today's totals, history paging, owner scoping (404),
// task/goal links (archived refused, purge unlinks), settings with expectedVersion, the CHECKs.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const MIN = 60_000;

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';
/** A timer answer, or an error envelope on a refusal. */
type Body = FocusState & { error?: unknown };

describe('focus (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, timezone = 'UTC') {
    const email = `focus.${label}.${Date.now()}.${++seq}@example.test`;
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
  const state = async (who: Signed) =>
    (await as(who, 'get', '/focus/state').expect(200)).body as FocusState;
  const start = async (who: Signed, body: Record<string, unknown> = {}, status = 201) =>
    (await as(who, 'post', '/focus/sessions').send(body).expect(status)).body as Body;
  const act = async (
    who: Signed,
    id: string,
    action: string,
    body: Record<string, unknown> = {},
    status = 200,
  ) =>
    (await as(who, 'post', `/focus/sessions/${id}/${action}`).send(body).expect(status))
      .body as Body;
  /** Moves a session's timestamps `ms` into the past (time passing while the tab sleeps). */
  const rewind = (id: string, ms: number) =>
    db.$executeRaw`UPDATE focus_sessions
      SET started_at = started_at - ${ms} * interval '1 millisecond',
          paused_at = paused_at - ${ms} * interval '1 millisecond'
      WHERE id = ${id}::uuid`;
  const settings = (who: Signed, body: Record<string, unknown>, status = 200) =>
    as(who, 'put', '/focus/settings')
      .send({
        focusMinutes: 25,
        shortBreakMinutes: 5,
        longBreakMinutes: 15,
        longBreakEvery: 4,
        dailyTargetMinutes: 120,
        autoStartBreaks: true,
        soundEnabled: true,
        ...body,
      })
      .expect(status);

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}focus`;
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

  it('starts on the server clock and settles a block that ran out while the tab slept', async () => {
    // The block is rewound 3 hours and then counted in "today": pick a zone where 3 hours ago is
    // still today (UTC+12 during the first hours of the UTC day), so the test passes at any hour.
    const who = await signedUp('settle', new Date().getUTCHours() < 4 ? 'Etc/GMT-12' : 'UTC');
    const empty = await state(who);
    expect(empty.active).toBeNull();
    expect(empty.settings.version).toBe(0);
    expect(empty.cycle).toEqual({ completedInCycle: 0, nextBreakKind: 'short_break' });
    const before = Date.now();
    const started = await start(who);
    const active = started.active!;
    expect(active).toMatchObject({ kind: 'focus', status: 'active', plannedMinutes: 25 });
    expect(Date.parse(active.startedAt)).toBeGreaterThanOrEqual(before - 1000);
    expect(Math.abs(Date.parse(started.serverNow) - Date.now())).toBeLessThan(5_000);

    // 3 hours pass with the tab asleep: completed at the natural end, credited exactly 25 min.
    await rewind(active.id, 3 * 60 * MIN);
    const later = await state(who);
    const row = await db.focusSession.findUniqueOrThrow({ where: { id: active.id } });
    expect(row.status).toBe('completed');
    expect(row.actualSeconds).toBe(25 * 60);
    expect(row.endedAt!.getTime() - row.startedAt.getTime()).toBe(25 * MIN);
    // The automatic 5-minute break started at that end and also ran out long ago.
    const brk = await db.focusSession.findFirstOrThrow({
      where: { userId: who.id, kind: 'short_break' },
    });
    expect(brk.startedAt.getTime()).toBe(row.endedAt!.getTime());
    expect(brk).toMatchObject({ status: 'completed', actualSeconds: 300 });
    expect(later.active).toBeNull();
    expect(later.lastEnded!.id).toBe(brk.id);
    expect(later.today).toMatchObject({ focusSeconds: 1500, completedSessions: 1 });
    expect(later.today.targetPercent).toBe(20);
    expect(later.cycle.completedInCycle).toBe(1);
  });

  it('pause / resume / extend / complete from timestamps; one active segment per user', async () => {
    const who = await signedUp('actions');
    const s = (await start(who, { plannedMinutes: 30, note: 'Draft intro' })).active!;
    await start(who, {}, 409).then((body) =>
      expect(body.error).toMatchObject({ code: 'CONFLICT', details: { reason: 'session_active' } }),
    );
    await rewind(s.id, 10 * MIN);
    const paused = (await act(who, s.id, 'pause')).active!;
    expect(paused.pausedAt).not.toBeNull();
    expect(paused.interruptions).toBe(1);
    await act(who, s.id, 'pause', {}, 409);
    // A 20-minute pause, then resume: paused time is excluded.
    await rewind(s.id, 20 * MIN);
    const resumed = (await act(who, s.id, 'resume')).active!;
    expect(resumed.pausedAt).toBeNull();
    expect(resumed.pausedMs).toBeGreaterThanOrEqual(20 * MIN - 2000);
    await act(who, s.id, 'resume', {}, 409);
    const extended = (await act(who, s.id, 'extend', { minutes: 10 })).active!;
    expect(extended.plannedMinutes).toBe(40);
    await act(who, s.id, 'extend', { minutes: 61 }, 400);
    await act(who, s.id, 'pause', { expectedVersion: 1 }, 409).then((body) =>
      expect(body.error).toMatchObject({ code: 'VERSION_CONFLICT' }),
    );
    await settings(who, { autoStartBreaks: false });
    const done = await act(who, s.id, 'complete', { note: 'Intro drafted' });
    expect(done.active).toBeNull();
    const row = await db.focusSession.findUniqueOrThrow({ where: { id: s.id } });
    expect(row.status).toBe('completed');
    expect(row.note).toBe('Intro drafted');
    // ~10 minutes counted (paused time excluded), never the client's word.
    expect(row.actualSeconds).toBeGreaterThanOrEqual(10 * 60 - 2);
    expect(row.actualSeconds).toBeLessThanOrEqual(10 * 60 + 5);
    // No automatic break when it is off; finishing again is harmless; other actions refuse.
    expect(await db.focusSession.count({ where: { userId: who.id } })).toBe(1);
    await act(who, s.id, 'complete');
    await act(who, s.id, 'pause', {}, 409).then((body) =>
      expect(body.error).toMatchObject({ details: { reason: 'session_ended' } }),
    );
  });

  it('refuses everything but finishing once the time ran out, and abandons stale pauses', async () => {
    const who = await signedUp('stale');
    await settings(who, { autoStartBreaks: false });
    const a = (await start(who, { kind: 'short_break' })).active!;
    // A 12-hour pause is abandoned at its pause.
    await act(who, a.id, 'pause');
    await rewind(a.id, 13 * 60 * MIN);
    const after = await state(who);
    expect(after.active).toBeNull();
    const row = await db.focusSession.findUniqueOrThrow({ where: { id: a.id } });
    expect(row.status).toBe('abandoned');
    expect(row.endedAt!.getTime()).toBeLessThan(Date.now() - 12 * 60 * MIN);
    // Abandoned focus blocks are history, not totals.
    const b = (await start(who)).active!;
    await rewind(b.id, 3 * MIN);
    await act(who, b.id, 'abandon');
    const st = await state(who);
    expect(st.today).toMatchObject({ focusSeconds: 0, completedSessions: 0, abandonedSessions: 1 });
  });

  it('takes the long break after the 4th focus block of the day', async () => {
    const who = await signedUp('cycle');
    let breakKind = '';
    for (let i = 1; i <= 4; i += 1) {
      const s = (await start(who, { plannedMinutes: 5 })).active!;
      await rewind(s.id, 5 * MIN + 1000);
      const st = await state(who);
      // The break started automatically and is still running (it began ~1 s ago).
      expect(st.active?.kind).toBe(i < 4 ? 'short_break' : 'long_break');
      breakKind = st.active!.kind;
      await act(who, st.active!.id, 'complete'); // skip the break
    }
    expect(breakKind).toBe('long_break');
    const st = await state(who);
    expect(st.cycle).toEqual({ completedInCycle: 0, nextBreakKind: 'short_break' });
    expect(st.today.completedSessions).toBe(4);
  });

  it('serialises concurrent starts: exactly one active segment', async () => {
    const who = await signedUp('race');
    const results = await Promise.all(
      Array.from({ length: 5 }, () => as(who, 'post', '/focus/sessions').send({})),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(4);
    expect(await db.focusSession.count({ where: { userId: who.id, status: 'active' } })).toBe(1);
    // The database itself refuses a second active row.
    await expect(
      db.focusSession.create({
        data: { userId: who.id, startedAt: new Date(), plannedMinutes: 25 },
      }),
    ).rejects.toThrow();
  });

  it('links a task or goal of the owner only; archived refused; purge unlinks', async () => {
    const who = await signedUp('links');
    const other = await signedUp('links-other');
    const task = (await as(who, 'post', '/tasks').send({ title: 'Essay' }).expect(201))
      .body as Task;
    const goal = (
      await as(who, 'post', '/goals').send({ title: 'Publish', type: 'professional' }).expect(201)
    ).body as Goal;
    const theirs = (await as(other, 'post', '/tasks').send({ title: 'Theirs' }).expect(201))
      .body as Task;
    await start(who, { taskId: theirs.id }, 404);
    await start(who, { kind: 'short_break', taskId: task.id }, 400);
    await db.task.update({ where: { id: task.id }, data: { archivedAt: new Date() } });
    await start(who, { taskId: task.id }, 409).then((b) =>
      expect(b.error).toMatchObject({ code: 'TASK_ARCHIVED' }),
    );
    await db.task.update({ where: { id: task.id }, data: { archivedAt: null } });
    const s = (await start(who, { taskId: task.id, goalId: goal.id })).active!;
    expect(s.task).toEqual({ id: task.id, title: 'Essay' });
    expect(s.goal).toEqual({ id: goal.id, title: 'Publish' });
    // Another user's session looks missing.
    await act(other, s.id, 'pause', {}, 404);
    await act(who, s.id, 'complete');
    await db.task.delete({ where: { id: task.id } });
    const row = await db.focusSession.findUniqueOrThrow({ where: { id: s.id } });
    expect(row.taskId).toBeNull();
    expect(row.goalId).toBe(goal.id);
    expect(row.userId).toBe(who.id);
  });

  it('pages the history with range totals', async () => {
    const who = await signedUp('history', 'Asia/Tehran');
    await settings(who, { autoStartBreaks: false });
    for (let i = 0; i < 3; i += 1) {
      const s = (await start(who, { plannedMinutes: 10 })).active!;
      await rewind(s.id, 11 * MIN);
      await state(who);
    }
    const page1 = (await as(who, 'get', '/focus/sessions?limit=2').expect(200))
      .body as FocusSessionList;
    expect(page1.items).toHaveLength(2);
    expect(page1.totals).toEqual({
      focusSeconds: 1800,
      completedSessions: 3,
      abandonedSessions: 0,
    });
    expect(page1.nextCursor).not.toBeNull();
    const page2 = (
      await as(who, 'get', `/focus/sessions?limit=2&cursor=${page1.nextCursor}`).expect(200)
    ).body as FocusSessionList;
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
    const ids = [...page1.items, ...page2.items].map((x) => x.id);
    expect(new Set(ids).size).toBe(3);
    await as(who, 'get', '/focus/sessions?from=2030-01-02&to=2030-01-01').expect(400);
    await as(who, 'get', '/focus/sessions?from=2020-01-01&to=2030-01-01').expect(400);
    await as(who, 'get', '/focus/sessions?cursor=nope!').expect(400);
    const other = await signedUp('history-other');
    const theirs = (await as(other, 'get', '/focus/sessions').expect(200)).body as FocusSessionList;
    expect(theirs.items).toEqual([]);
  });

  it('saves settings with expectedVersion and keeps them within bounds', async () => {
    const who = await signedUp('settings');
    const first = (await settings(who, { focusMinutes: 50, expectedVersion: 0 }))
      .body as FocusSettings;
    expect(first).toMatchObject({ focusMinutes: 50, version: 1 });
    await settings(who, { focusMinutes: 45, expectedVersion: 0 }, 409);
    const same = (await settings(who, { focusMinutes: 50 })).body as FocusSettings;
    expect(same.version).toBe(1);
    await settings(who, { focusMinutes: 4 }, 400);
    const s = (await start(who)).active!;
    expect(s.plannedMinutes).toBe(50);
    await expect(
      db.$executeRaw`UPDATE focus_settings SET long_break_every = 1 WHERE user_id = ${who.id}::uuid`,
    ).rejects.toThrow();
    await expect(
      db.$executeRaw`UPDATE focus_sessions SET actual_seconds = 10 WHERE id = ${s.id}::uuid`,
    ).rejects.toThrow();
    await expect(
      db.$executeRaw`UPDATE focus_sessions SET kind = 'short_break', task_id = ${s.id}::uuid WHERE id = ${s.id}::uuid`,
    ).rejects.toThrow();
  });

  it('requires a session', async () => {
    await http().get('/api/v1/focus/state').expect(401);
    await http().get('/api/v1/focus/settings').expect(401);
  });
});
