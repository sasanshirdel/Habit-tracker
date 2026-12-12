import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { Habit, NotificationPreferences } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P8-07, ADR-0073): the reminder scan through `NotificationService.notify` on a
// real PostgreSQL — habit reminder times (API round trip), the due / checked-in skip rules, task
// reminders of open tasks only, goal deadlines (7 days and 1 day before, not when completed), a
// focus session whose time is up, the opt-in inactivity nudge (at most once a week), exactly-once
// across overlapping runs, the grace window after downtime, DST in New York, a disabled preference
// and user isolation. Every run uses a fixed clock far from the other suites' data.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const MINUTE = 60_000;
const DAY = 86_400_000;

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Scan = (now: Date) => Promise<Record<string, Record<string, number>>>;

describe('reminders scan (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let scan: Scan;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, timezone = 'Asia/Tehran') {
    const email = `reminders.${label}.${Date.now()}.${++seq}@example.test`;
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
  const habit = async (who: Signed, body: Record<string, unknown> = {}) =>
    (
      await as(who, 'post', '/habits')
        .send({
          name: 'Read',
          type: 'binary',
          schedule: { kind: 'daily' },
          startsOn: '2026-01-01',
          ...body,
        })
        .expect(201)
    ).body.habit as Habit;
  const mine = (who: Signed) =>
    db.notification.findMany({ where: { userId: who.id }, orderBy: { createdAt: 'asc' } });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}reminders`;
    process.env.TRUST_PROXY = '1';
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const { NotificationService } = await import('../src/modules/notifications/index.js');
    const { ReminderScanService } = await import('../src/modules/reminders/index.js');
    const { PrismaService } = await import('../src/database/index.js');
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
    const scanner = new ReminderScanService(app.get(PrismaService), app.get(NotificationService));
    scan = (now) => scanner.scan(now) as unknown as ReturnType<Scan>;
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
  });

  it('habit reminder times round-trip through the API (sorted, at most 3, distinct)', async () => {
    const me = await signedUp('api');
    const created = await habit(me, { reminderTimes: ['21:00', '07:30'] });
    expect(created.reminderTimes).toEqual(['07:30', '21:00']);
    const updated = (
      await as(me, 'patch', `/habits/${created.id}`)
        .send({ reminderTimes: ['08:15'], expectedVersion: created.version })
        .expect(200)
    ).body.habit as Habit;
    expect(updated.reminderTimes).toEqual(['08:15']);
    await as(me, 'patch', `/habits/${created.id}`)
      .send({ reminderTimes: ['08:00', '09:00', '10:00', '11:00'] })
      .expect(400);
    await as(me, 'patch', `/habits/${created.id}`)
      .send({ reminderTimes: ['08:00', '08:00'] })
      .expect(400);
    await as(me, 'patch', `/habits/${created.id}`)
      .send({ reminderTimes: ['8:00'] })
      .expect(400);
  });

  it('sends a habit reminder once at local time (Asia/Tehran), across overlapping runs', async () => {
    const me = await signedUp('habit');
    const h = await habit(me, { name: 'Stretch', reminderTimes: ['07:30'] });
    // 07:30 +03:30 = 04:00Z.
    await scan(new Date('2030-06-10T03:57:00Z'));
    expect(await mine(me)).toHaveLength(0);
    await scan(new Date('2030-06-10T04:02:00Z'));
    await scan(new Date('2030-06-10T04:07:00Z'));
    await scan(new Date('2030-06-10T04:12:00Z'));
    const rows = await mine(me);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: 'habits',
      type: 'habit.reminder',
      titleKey: 'habitReminder.title',
      params: { habit: 'Stretch' },
      link: `/habits/${h.id}`,
      dedupeKey: `habit:${h.id}:2030-06-10:07:30`,
    });
    // The in-app centre shows it.
    const list = await as(me, 'get', '/notifications').expect(200);
    expect(list.body.data).toHaveLength(1);
  });

  it('skips a habit already checked in that day, and days it is not due', async () => {
    const me = await signedUp('checked');
    const done = await habit(me, { name: 'Done', reminderTimes: ['07:30'] });
    await db.habitOccurrence.create({
      data: {
        userId: me.id,
        habitId: done.id,
        habitType: 'binary',
        localDate: new Date('2030-06-11T00:00:00Z'),
        value: 1,
      },
    });
    // Weekdays only Monday (ISO 1); 2030-06-11 is a Tuesday.
    await habit(me, {
      name: 'Mondays',
      schedule: { kind: 'weekdays', daysOfWeek: [1] },
      reminderTimes: ['07:30'],
    });
    await scan(new Date('2030-06-11T04:05:00Z'));
    expect(await mine(me)).toHaveLength(0);
  });

  it('skips after downtime longer than the grace window', async () => {
    const me = await signedUp('grace');
    await habit(me, { reminderTimes: ['07:30'] });
    await scan(new Date('2030-06-12T04:31:00Z'));
    expect(await mine(me)).toHaveLength(0);
    await scan(new Date('2030-06-12T04:29:00Z'));
    expect(await mine(me)).toHaveLength(1);
  });

  it('follows DST in New York: 09:00 local is 13:00Z after the switch, 14:00Z before', async () => {
    const me = await signedUp('dst', 'America/New_York');
    const h = await habit(me, { reminderTimes: ['09:00'] });
    await scan(new Date('2031-03-08T14:03:00Z')); // Saturday, EST
    await scan(new Date('2031-03-09T13:03:00Z')); // Sunday, EDT (switch at 02:00)
    await scan(new Date('2031-03-09T14:03:00Z')); // an hour later: nothing new
    const keys = (await mine(me)).map((n) => n.dedupeKey);
    expect(keys).toEqual([`habit:${h.id}:2031-03-08:09:00`, `habit:${h.id}:2031-03-09:09:00`]);
  });

  it('stores nothing while the category is off, and keeps users apart', async () => {
    const off = await signedUp('off');
    const other = await signedUp('other');
    await as(off, 'put', '/notification-preferences')
      .send({ categories: { habits: { in_app: false, push: false, email: false } } })
      .expect(200);
    await habit(off, { reminderTimes: ['07:30'] });
    const theirs = await habit(other, { name: 'Theirs', reminderTimes: ['07:30'] });
    const counts = await scan(new Date('2030-06-13T04:01:00Z'));
    expect(counts.habits!.disabled).toBeGreaterThanOrEqual(1);
    expect(await mine(off)).toHaveLength(0);
    const rows = await mine(other);
    expect(rows.map((n) => n.link)).toEqual([`/habits/${theirs.id}`]);
    const list = await as(off, 'get', '/notifications').expect(200);
    expect(list.body.data).toEqual([]);
  });

  it('sends task reminders of open tasks only', async () => {
    const me = await signedUp('tasks', 'UTC');
    const reminders = [{ kind: 'before_due', daysBefore: 1, time: '09:00' }];
    const open = await as(me, 'post', '/tasks')
      .send({ title: 'File taxes', dueDate: '2030-07-02', reminders })
      .expect(201);
    await as(me, 'post', '/tasks')
      .send({ title: 'Already done', dueDate: '2030-07-02', reminders, status: 'completed' })
      .expect(201);
    await as(me, 'post', '/tasks')
      .send({
        title: 'On a date',
        reminders: [{ kind: 'on_date', date: '2030-07-01', time: '09:10' }],
      })
      .expect(201);
    await scan(new Date('2030-07-01T09:12:00Z'));
    await scan(new Date('2030-07-01T09:17:00Z'));
    const rows = await mine(me);
    expect(rows.map((n) => n.params)).toEqual(
      expect.arrayContaining([{ task: 'File taxes' }, { task: 'On a date' }]),
    );
    expect(rows).toHaveLength(2);
    const taskId = (open.body as { id: string }).id;
    expect(rows.map((n) => n.dedupeKey)).toContain(`task:${taskId}:2030-07-01:09:00`);
  });

  it('reminds of a goal deadline 7 days and 1 day before, unless completed', async () => {
    const me = await signedUp('goals', 'UTC');
    await as(me, 'put', '/notification-preferences')
      .send({ reminders: { time: '08:00', inactivity: false, inactivityDays: 3 } })
      .expect(200);
    await as(me, 'post', '/goals')
      .send({
        title: 'Run 10k',
        type: 'personal',
        startDate: '2030-01-01',
        targetDate: '2030-08-08',
      })
      .expect(201);
    await as(me, 'post', '/goals')
      .send({
        title: 'Finished',
        type: 'personal',
        startDate: '2030-01-01',
        targetDate: '2030-08-08',
        status: 'completed',
      })
      .expect(201);
    await scan(new Date('2030-08-01T08:04:00Z'));
    await scan(new Date('2030-08-07T08:04:00Z'));
    await scan(new Date('2030-08-07T08:09:00Z'));
    const rows = await mine(me);
    expect(rows.map((n) => n.type)).toEqual(['goal.due_week', 'goal.due_tomorrow']);
    expect(rows.every((n) => (n.params as { goal: string }).goal === 'Run 10k')).toBe(true);
  });

  it('tells a running focus session its time is up, once', async () => {
    const me = await signedUp('focus');
    const now = new Date('2030-09-01T10:00:00Z');
    await db.focusSession.create({
      data: {
        userId: me.id,
        kind: 'focus',
        status: 'active',
        startedAt: new Date(now.getTime() - 27 * MINUTE),
        pausedMs: 0,
        plannedMinutes: 25,
      },
    });
    await scan(now);
    await scan(new Date(now.getTime() + 5 * MINUTE));
    const rows = await mine(me);
    expect(rows.map((n) => n.type)).toEqual(['focus.ended']);
  });

  it('nudges after N days without a check-in, only when opted in, at most once a week', async () => {
    const me = await signedUp('idle', 'UTC');
    const quiet = await signedUp('idle-off', 'UTC');
    await habit(me);
    await habit(quiet);
    await db.habit.updateMany({
      where: { userId: { in: [me.id, quiet.id] } },
      data: { createdAt: new Date('2030-09-01T00:00:00Z') },
    });
    const prefs = (
      await as(me, 'put', '/notification-preferences')
        .send({ reminders: { time: '09:00', inactivity: true, inactivityDays: 4 } })
        .expect(200)
    ).body as NotificationPreferences;
    expect(prefs.reminders).toEqual({ time: '09:00', inactivity: true, inactivityDays: 4 });
    const day = (d: number) => new Date(Date.parse('2030-09-10T09:03:00Z') + d * DAY);
    await scan(day(0));
    await scan(day(1)); // within the week: no second nudge
    await scan(day(7)); // a week later: again
    const rows = await mine(me);
    expect(rows.map((n) => n.dedupeKey)).toEqual([
      'inactivity:2030-09-10',
      'inactivity:2030-09-17',
    ]);
    expect(rows[0]!.params).toEqual({ days: 4 });
    expect(await mine(quiet)).toHaveLength(0);
  });

  it('validates and exports the reminder settings', async () => {
    const me = await signedUp('settings');
    const defaults = (await as(me, 'get', '/notification-preferences').expect(200))
      .body as NotificationPreferences;
    expect(defaults.reminders).toEqual({ time: '09:00', inactivity: false, inactivityDays: 3 });
    for (const reminders of [
      { time: '9:00', inactivity: false, inactivityDays: 3 },
      { time: '09:00', inactivity: true, inactivityDays: 1 },
      { time: '09:00', inactivity: true, inactivityDays: 15 },
    ]) {
      await as(me, 'put', '/notification-preferences').send({ reminders }).expect(400);
    }
    await as(me, 'put', '/notification-preferences')
      .send({ reminders: { time: '07:45', inactivity: true, inactivityDays: 5 } })
      .expect(200);
    const h = await habit(me, { reminderTimes: ['06:00'] });
    const res = await as(me, 'post', '/account/export').send().expect(200);
    expect(res.body.sections.notifications.reminders).toEqual({
      time: '07:45',
      inactivity: true,
      inactivityDays: 5,
    });
    const exported = JSON.stringify(res.body.sections.habits);
    expect(exported).toContain(h.id);
    expect(exported).toContain('"reminderTimes":["06:00"]');
  });
});
