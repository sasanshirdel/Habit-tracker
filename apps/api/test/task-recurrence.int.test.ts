import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { Task } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { UserDataExportRegistry, UserDataExportService } from '../src/data-export/index.js';
import type { PrismaService } from '../src/database/index.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { AccountPurgeService } from '../src/modules/identity/index.js';
import { TaskService, TasksDataExportContributor } from '../src/modules/tasks/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P4-05, ADR-0044): recurring tasks and reminder definitions through the whole
// app on a real PostgreSQL + Redis — next occurrence on completion (copied fields, unticked
// checklist), idempotency under retries and concurrent completions, stop and "this and future",
// the user's time zone deciding "today", validation, owner scoping, CHECKs, export and purge.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const ZONE = 'Asia/Tehran';
const DAY_MS = 86_400_000;

type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('recurring tasks (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, timezone = ZONE) {
    const email = `recur.${label}.${Date.now()}.${++seq}@example.test`;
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

  const as = (who: Signed, method: Method, path: string, options: { csrf?: boolean } = {}) => {
    const req = http()[method](`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);
    if (method !== 'get' && options.csrf !== false) req.set('X-CSRF-Token', who.csrf);
    return req;
  };
  const createTask = async (who: Signed, body: Record<string, unknown> = {}) =>
    (
      await as(who, 'post', '/tasks')
        .send({ title: 'Task', ...body })
        .expect(201)
    ).body as Task;
  const list = async (who: Signed) =>
    (await as(who, 'get', '/tasks?parentId=none&sort=due_date').expect(200)).body.data as Task[];
  const patch = async (who: Signed, id: string, body: Record<string, unknown>, status = 200) =>
    (await as(who, 'patch', `/tasks/${id}`).send(body).expect(status)).body as Task;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}recur`;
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

  const weekly = { frequency: 'weekly', weekdays: [1, 4] };
  // Far in the future, so "today" never skips an occurrence in these tests.
  const MONDAY = '2030-01-07';

  it('completing an occurrence creates the next one, copying the task with an unticked checklist', async () => {
    const who = await signedUp('next');
    const task = await createTask(who, {
      title: 'Water plants',
      notes: 'Balcony',
      priority: 'high',
      startDate: '2030-01-05',
      dueDate: MONDAY,
      estimatedMinutes: 15,
      actualMinutes: 3,
      tags: ['home'],
      checklist: [{ title: 'Ficus', done: true }, { title: 'Basil' }],
      recurrence: weekly,
      reminders: [
        { kind: 'before_due', daysBefore: 1, time: '20:00' },
        { kind: 'on_date', date: '2030-01-06', time: '09:00' },
      ],
    });
    expect(task.recurrence).toMatchObject({
      anchorDate: MONDAY,
      occurrenceDate: MONDAY,
      active: true,
      nextOccurrenceDate: '2030-01-10',
      rrule: 'FREQ=WEEKLY;BYDAY=MO,TH',
      rule: { frequency: 'weekly', interval: 1, weekdays: [1, 4], calendar: 'gregorian' },
    });
    expect(task.reminders).toHaveLength(2);

    const done = await patch(who, task.id, { status: 'completed' });
    expect(done.recurrence).toMatchObject({ active: false, nextOccurrenceDate: null });
    const open = (await list(who)).filter((t) => t.status === 'todo');
    expect(open).toHaveLength(1);
    const next = open[0]!;
    expect(next).toMatchObject({
      title: 'Water plants',
      notes: 'Balcony',
      priority: 'high',
      dueDate: '2030-01-10',
      startDate: '2030-01-08',
      estimatedMinutes: 15,
      actualMinutes: null,
      completedAt: null,
      tags: [{ name: 'home' }],
      checklist: [
        { title: 'Ficus', done: false },
        { title: 'Basil', done: false },
      ],
      reminders: [{ kind: 'before_due', daysBefore: 1, time: '20:00' }],
      recurrence: {
        seriesId: task.recurrence!.seriesId,
        occurrenceDate: '2030-01-10',
        active: true,
        nextOccurrenceDate: '2030-01-14',
      },
    });

    // Retried or repeated completions never create a second next task.
    await patch(who, task.id, { status: 'completed' });
    await patch(who, task.id, { status: 'todo' });
    await patch(who, task.id, { status: 'cancelled' });
    expect(
      (await list(who)).filter((t) => t.recurrence?.occurrenceDate === '2030-01-10'),
    ).toHaveLength(1);
    expect(await db.task.count({ where: { userId: who.id } })).toBe(2);

    // Cancelling the open occurrence hands over too.
    await patch(who, next.id, { status: 'cancelled' });
    expect((await list(who)).map((t) => t.recurrence?.occurrenceDate)).toContain('2030-01-14');
  });

  it('concurrent completions of the same occurrence create exactly one next task', async () => {
    const who = await signedUp('race');
    const task = await createTask(who, { dueDate: MONDAY, recurrence: { frequency: 'daily' } });
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        as(who, 'patch', `/tasks/${task.id}`).send({ status: 'completed' }),
      ),
    );
    expect(results.every((r) => r.status === 200)).toBe(true);
    const rows = await db.task.findMany({
      where: { userId: who.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(rows).toHaveLength(2);
    expect(rows[1]!.recurrenceDate?.toISOString().slice(0, 10)).toBe('2030-01-08');
  });

  it('count and until end the series; stopping it ends it; "this and future" replaces the rule', async () => {
    const who = await signedUp('end');
    const counted = await createTask(who, {
      title: 'Counted',
      dueDate: MONDAY,
      recurrence: { frequency: 'daily', count: 2 },
    });
    await patch(who, counted.id, { status: 'completed' });
    const second = (await list(who)).find((t) => t.title === 'Counted' && t.status === 'todo')!;
    expect(second.recurrence).toMatchObject({ occurrenceDate: '2030-01-08', active: false });
    await patch(who, second.id, { status: 'completed' });
    expect((await list(who)).filter((t) => t.title === 'Counted')).toHaveLength(2);

    const stopped = await createTask(who, {
      title: 'Stopped',
      dueDate: MONDAY,
      recurrence: weekly,
    });
    const afterStop = await patch(who, stopped.id, { recurrence: null });
    expect(afterStop.recurrence).toMatchObject({
      active: false,
      seriesId: stopped.recurrence!.seriesId,
    });
    expect(afterStop.version).toBe(stopped.version + 1);
    // Stopping again changes nothing (no version bump).
    expect((await patch(who, stopped.id, { recurrence: null })).version).toBe(afterStop.version);
    await patch(who, stopped.id, { status: 'completed' });
    expect((await list(who)).filter((t) => t.title === 'Stopped')).toHaveLength(1);

    const changed = await createTask(who, {
      title: 'Changed',
      dueDate: MONDAY,
      recurrence: weekly,
    });
    // Same rule again: no change.
    expect((await patch(who, changed.id, { recurrence: weekly })).version).toBe(changed.version);
    const replaced = await patch(who, changed.id, {
      dueDate: '2030-01-09',
      recurrence: { frequency: 'monthly', monthDays: [-1] },
    });
    expect(replaced.recurrence!.seriesId).not.toBe(changed.recurrence!.seriesId);
    expect(replaced.recurrence).toMatchObject({
      anchorDate: '2030-01-09',
      occurrenceDate: '2030-01-09',
      nextOccurrenceDate: '2030-01-31',
      rrule: 'FREQ=MONTHLY;BYMONTHDAY=-1',
    });
    const old = await db.taskRecurrenceSeries.findUniqueOrThrow({
      where: { id: changed.recurrence!.seriesId },
    });
    expect(old.stoppedAt).not.toBeNull();
    await patch(who, changed.id, { status: 'completed' });
    expect(
      (await list(who)).find((t) => t.title === 'Changed' && t.status === 'todo')?.dueDate,
    ).toBe('2030-01-31');
  });

  it('"today" in the user’s profile time zone skips occurrences already past', async () => {
    // 2027-03-10 11:00 UTC is already 03-11 in Kiritimati (UTC+14) but still 03-10 in Pago Pago (UTC-11).
    const now = new Date('2027-03-10T11:00:00Z');
    const service = app.get(TaskService);
    const east = await signedUp('east', 'Pacific/Kiritimati');
    const west = await signedUp('west', 'Pacific/Pago_Pago');
    for (const who of [east, west]) {
      const task = await createTask(who, {
        dueDate: '2027-03-01',
        recurrence: { frequency: 'daily' },
      });
      await service.update(who.id, task.id, { status: 'completed' }, { now });
    }
    const nextOf = async (who: Signed) =>
      (await list(who)).find((t) => t.status === 'todo')!.dueDate;
    expect(await nextOf(east)).toBe('2027-03-11');
    expect(await nextOf(west)).toBe('2027-03-10');
  });

  it('validates recurrence and reminders against the task', async () => {
    const who = await signedUp('valid');
    const fields = async (
      body: Record<string, unknown>,
      path = '/tasks',
      method: Method = 'post',
    ) =>
      (
        (
          await as(who, method, path)
            .send({ title: 'T', ...body })
            .expect(400)
        ).body.error.details.issues as { field: string }[]
      ).map((i) => i.field);
    expect(await fields({ recurrence: weekly })).toContain('body.recurrence');
    expect(await fields({ dueDate: MONDAY, recurrence: { frequency: 'weekly' } })).toContain(
      'body.recurrence.weekdays',
    );
    expect(
      await fields({ reminders: [{ kind: 'before_due', daysBefore: 0, time: '09:00' }] }),
    ).toContain('body.reminders');
    const parent = await createTask(who, { dueDate: MONDAY });
    expect(await fields({ parentId: parent.id, dueDate: MONDAY, recurrence: weekly })).toContain(
      'body.recurrence',
    );
    const recurring = await createTask(who, {
      dueDate: MONDAY,
      recurrence: weekly,
      reminders: [{ kind: 'before_due', daysBefore: 0, time: '09:00' }],
    });
    const issues = async (body: Record<string, unknown>) =>
      (
        (await as(who, 'patch', `/tasks/${recurring.id}`).send(body).expect(400)).body.error.details
          .issues as { field: string }[]
      ).map((i) => i.field);
    expect(await issues({ dueDate: null })).toEqual(['body.recurrence', 'body.reminders']);
    await patch(who, recurring.id, { reminders: [] });
    expect(await issues({ dueDate: null })).toEqual(['body.recurrence']);
    expect(
      await issues({
        reminders: Array.from({ length: 6 }, (_, i) => ({
          kind: 'on_date',
          date: MONDAY,
          time: `0${i}:00`,
        })),
      }),
    ).toEqual(['body.reminders']);
    // After stopping the series the dates may go.
    await patch(who, recurring.id, { recurrence: null });
    expect((await patch(who, recurring.id, { dueDate: null })).dueDate).toBeNull();
  });

  it('preview answers the next occurrences; other users’ tasks stay 404', async () => {
    const who = await signedUp('preview');
    const other = await signedUp('other');
    const res = await as(who, 'post', '/tasks/recurrence-preview')
      .send({
        rule: { frequency: 'monthly', ordinalWeekdays: [{ weekday: 5, ordinal: -1 }] },
        anchorDate: '2026-12-01',
        count: 3,
      })
      .expect(200);
    expect(res.body).toEqual({
      dates: ['2026-12-25', '2027-01-29', '2027-02-26'],
      rrule: 'FREQ=MONTHLY;BYDAY=-1FR',
    });
    await as(who, 'post', '/tasks/recurrence-preview')
      .send({ rule: { frequency: 'daily' } })
      .expect(400);
    await as(who, 'post', '/tasks/recurrence-preview', { csrf: false })
      .send({ rule: { frequency: 'daily' }, anchorDate: '2026-12-01' })
      .expect(403);

    const mine = await createTask(who, { dueDate: MONDAY, recurrence: weekly });
    await as(other, 'patch', `/tasks/${mine.id}`).send({ recurrence: null }).expect(404);
    await as(other, 'patch', `/tasks/${mine.id}`).send({ status: 'completed' }).expect(404);
    expect(await db.task.count({ where: { userId: who.id } })).toBe(1);
    const series = await db.taskRecurrenceSeries.findUniqueOrThrow({
      where: { id: mine.recurrence!.seriesId },
    });
    expect(series.stoppedAt).toBeNull();
  });

  it('the database enforces the recurrence rules too', async () => {
    const who = await signedUp('checks');
    const other = await signedUp('checks-other');
    const task = await createTask(who, { dueDate: MONDAY, recurrence: weekly });
    const plain = await createTask(who, { dueDate: MONDAY });
    const seriesId = task.recurrence!.seriesId;
    // A series date without a series, a series without a date, another user's series.
    await expect(
      db.$executeRaw`UPDATE tasks SET recurrence_date = '2030-01-07' WHERE id = ${plain.id}::uuid`,
    ).rejects.toThrow();
    await expect(
      db.$executeRaw`UPDATE tasks SET recurrence_series_id = ${seriesId}::uuid WHERE id = ${plain.id}::uuid`,
    ).rejects.toThrow();
    const foreign = await createTask(other, { dueDate: MONDAY });
    await expect(
      db.$executeRaw`UPDATE tasks SET recurrence_series_id = ${seriesId}::uuid, recurrence_date = '2030-02-01' WHERE id = ${foreign.id}::uuid`,
    ).rejects.toThrow();
    // One task per occurrence.
    await expect(
      db.$executeRaw`UPDATE tasks SET recurrence_series_id = ${seriesId}::uuid, recurrence_date = '2030-01-07' WHERE id = ${plain.id}::uuid`,
    ).rejects.toThrow();
    // Reminders: an array of at most five.
    await expect(
      db.$executeRaw`UPDATE tasks SET reminders = '{}'::jsonb WHERE id = ${plain.id}::uuid`,
    ).rejects.toThrow();
    await expect(
      db.$executeRaw`UPDATE tasks SET reminders = '[1,2,3,4,5,6]'::jsonb WHERE id = ${plain.id}::uuid`,
    ).rejects.toThrow();
  });

  it('the export carries the series; the account purge erases them', async () => {
    const who = await signedUp('export');
    const task = await createTask(who, { dueDate: MONDAY, recurrence: weekly });
    await patch(who, task.id, { status: 'completed' });
    const registry = new UserDataExportRegistry();
    new TasksDataExportContributor(registry).onModuleInit();
    const file = await new UserDataExportService(
      db as unknown as PrismaService,
      registry,
    ).exportFor(who.id);
    const section = file.sections.tasks as {
      tasks: Task[];
      recurrenceSeries: { id: string; anchorDate: string; latestDate: string }[];
    };
    expect(section.recurrenceSeries).toEqual([
      expect.objectContaining({
        id: task.recurrence!.seriesId,
        anchorDate: MONDAY,
        latestDate: '2030-01-10',
        stoppedAt: null,
      }),
    ]);
    expect(section.tasks.every((t) => t.recurrence?.seriesId === task.recurrence!.seriesId)).toBe(
      true,
    );

    await db.user.update({
      where: { id: who.id },
      data: { deletedAt: new Date(Date.now() - 31 * DAY_MS) },
    });
    await new AccountPurgeService(db as unknown as PrismaService).purgeExpired();
    expect(await db.task.count({ where: { userId: who.id } })).toBe(0);
    expect(await db.taskRecurrenceSeries.count({ where: { userId: who.id } })).toBe(0);
  });
});
