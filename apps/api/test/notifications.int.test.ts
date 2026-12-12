import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type {
  AppNotification,
  NotificationList,
  NotificationPreferences,
} from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P8-04, ADR-0070): notifications through the whole app on a real PostgreSQL +
// Redis — `NotificationService.notify` as the producer, the centre endpoints (list with cursor and
// unread filter, unread count, read, read all, dismiss), user isolation (404), dedupe uniqueness in
// the database, preferences (defaults, partial save, quiet hours, disabled categories), the purge,
// the export section and the cascade of a hard account delete. The generated-review producer is
// covered in `generated-reviews.int.test.ts`.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const DAY_MS = 86_400_000;

type Method = 'get' | 'post' | 'put' | 'delete';
type NotifyFn = (
  userId: string,
  input: Record<string, unknown>,
  options?: { now?: Date; expiresAt?: Date },
) => Promise<{ status: string; notificationId: string | null }>;

describe('notifications (whole API on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let notify: NotifyFn;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, timezone = 'Asia/Tehran') {
    const email = `notifications.${label}.${Date.now()}.${++seq}@example.test`;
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
  const list = async (who: Signed, query: Record<string, string> = {}) =>
    (await as(who, 'get', '/notifications').query(query).expect(200)).body as NotificationList;
  const unread = async (who: Signed) =>
    ((await as(who, 'get', '/notifications/unread-count').expect(200)).body as { count: number })
      .count;
  const make = (who: Signed, n: number, extra: Record<string, unknown> = {}) =>
    notify(who.id, {
      category: 'reports',
      type: 'test.sample',
      titleKey: 'reviewWeeklyReady.title',
      bodyKey: 'reviewWeeklyReady.body',
      params: { n },
      link: '/reviews',
      ...extra,
    });

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}notifications`;
    process.env.TRUST_PROXY = '1';
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const { NotificationService } = await import('../src/modules/notifications/index.js');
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
    const service = app.get(NotificationService);
    notify = (userId, input, options) =>
      service.notify(userId, input as Parameters<typeof service.notify>[1], options);
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    delete process.env.TRUST_PROXY;
  });

  it('lists newest first with cursor pagination, an unread filter and the unread count', async () => {
    const me = await signedUp('list');
    expect(await list(me)).toEqual({
      data: [],
      page: { nextCursor: null, hasMore: false, limit: 20 },
      unreadCount: 0,
    });
    const base = Date.now() - 60_000;
    for (let i = 0; i < 5; i++) {
      expect((await make(me, i)).status).toBe('created');
      await db.notification.updateMany({
        where: { userId: me.id, params: { equals: { n: i } } },
        data: { createdAt: new Date(base + i * 1000) },
      });
    }
    const first = await list(me, { limit: '2' });
    expect(first.data.map((n) => n.params.n)).toEqual([4, 3]);
    expect(first.page).toMatchObject({ hasMore: true, limit: 2 });
    expect(first.unreadCount).toBe(5);
    const second = await list(me, { limit: '2', cursor: first.page.nextCursor! });
    expect(second.data.map((n) => n.params.n)).toEqual([2, 1]);
    const third = await list(me, { limit: '2', cursor: second.page.nextCursor! });
    expect(third.data.map((n) => n.params.n)).toEqual([0]);
    expect(third.page).toEqual({ nextCursor: null, hasMore: false, limit: 2 });
    expect(first.data[0]).toEqual({
      id: expect.any(String),
      category: 'reports',
      type: 'test.sample',
      titleKey: 'reviewWeeklyReady.title',
      bodyKey: 'reviewWeeklyReady.body',
      params: { n: 4 },
      link: '/reviews',
      createdAt: expect.any(String),
      readAt: null,
    } satisfies AppNotification);
    // Read one, then the unread filter and count follow.
    const read = (await as(me, 'post', `/notifications/${first.data[0]!.id}/read`).expect(200))
      .body as AppNotification;
    expect(read.readAt).not.toBeNull();
    const again = (await as(me, 'post', `/notifications/${read.id}/read`).expect(200))
      .body as AppNotification;
    expect(again.readAt).toBe(read.readAt);
    expect(await unread(me)).toBe(4);
    expect((await list(me, { unread: 'true' })).data.map((n) => n.params.n)).toEqual([3, 2, 1, 0]);
    // Read all.
    expect((await as(me, 'post', '/notifications/read-all').expect(200)).body).toEqual({
      updated: 4,
    });
    expect(await unread(me)).toBe(0);
    expect((await list(me, { unread: 'true' })).data).toEqual([]);
    // Bad input.
    await as(me, 'get', '/notifications').query({ cursor: 'not-a-cursor' }).expect(400);
    await as(me, 'get', '/notifications').query({ limit: '51' }).expect(400);
    await as(me, 'post', '/notifications/not-a-uuid/read').expect(400);
  });

  it('dismiss hides a notification (idempotent); expired ones are not shown', async () => {
    const me = await signedUp('dismiss');
    const a = await make(me, 1);
    await make(me, 2);
    await as(me, 'delete', `/notifications/${a.notificationId}`).expect(204);
    await as(me, 'delete', `/notifications/${a.notificationId}`).expect(204);
    expect((await list(me)).data.map((n) => n.params.n)).toEqual([2]);
    await as(me, 'post', `/notifications/${a.notificationId}/read`).expect(404);
    // Expired: kept until the purge but never listed or counted.
    await make(me, 3, { dedupeKey: 'old' });
    await db.notification.updateMany({
      where: { userId: me.id, dedupeKey: 'old' },
      data: { createdAt: new Date(Date.now() - 2 * DAY_MS), expiresAt: new Date(Date.now() - 1) },
    });
    expect((await list(me)).data.map((n) => n.params.n)).toEqual([2]);
    expect(await unread(me)).toBe(1);
  });

  it('isolates users: someone else’s notification looks missing', async () => {
    const me = await signedUp('owner');
    const other = await signedUp('intruder');
    const mine = await make(me, 1);
    await as(other, 'post', `/notifications/${mine.notificationId}/read`).expect(404);
    await as(other, 'delete', `/notifications/${mine.notificationId}`).expect(404);
    expect((await list(other)).data).toEqual([]);
    expect((await as(other, 'post', '/notifications/read-all').expect(200)).body).toEqual({
      updated: 0,
    });
    expect(await unread(me)).toBe(1);
    expect((await list(me)).data[0]!.readAt).toBeNull();
    // Signed out: 401.
    await http().get('/api/v1/notifications').expect(401);
  });

  it('de-duplicates per user in the database, also after dismissing', async () => {
    const me = await signedUp('dedupe');
    const other = await signedUp('dedupe2');
    expect((await make(me, 1, { dedupeKey: 'review:weekly:2026-11-23' })).status).toBe('created');
    expect((await make(me, 1, { dedupeKey: 'review:weekly:2026-11-23' })).status).toBe('duplicate');
    // The same key for another user is independent.
    expect((await make(other, 1, { dedupeKey: 'review:weekly:2026-11-23' })).status).toBe(
      'created',
    );
    const [row] = (await list(me)).data;
    await as(me, 'delete', `/notifications/${row!.id}`).expect(204);
    expect((await make(me, 1, { dedupeKey: 'review:weekly:2026-11-23' })).status).toBe('duplicate');
    // The unique index itself refuses a second row.
    await expect(
      db.notification.create({
        data: {
          userId: me.id,
          category: 'reports',
          type: 't',
          titleKey: 'a.b',
          dedupeKey: 'review:weekly:2026-11-23',
          expiresAt: new Date(Date.now() + DAY_MS),
        },
      }),
    ).rejects.toThrow();
    // Concurrent producers with one key store one row.
    const results = await Promise.all(
      Array.from({ length: 5 }, () => make(me, 9, { dedupeKey: 'race' })),
    );
    expect(results.filter((r) => r.status === 'created')).toHaveLength(1);
    expect(await db.notification.count({ where: { userId: me.id, dedupeKey: 'race' } })).toBe(1);
  });

  it('preferences: defaults, partial save, quiet hours, and a disabled category stores nothing', async () => {
    const me = await signedUp('prefs', 'America/New_York');
    const defaults = (await as(me, 'get', '/notification-preferences').expect(200))
      .body as NotificationPreferences;
    expect(defaults.channels).toEqual([
      { channel: 'in_app', available: true },
      { channel: 'push', available: false },
      { channel: 'email', available: false },
    ]);
    expect(defaults.categories.reports).toEqual({ in_app: true, push: false, email: false });
    expect(defaults.quietHours).toEqual({ enabled: false, start: '22:00', end: '07:00' });
    expect(defaults.timeZone).toBe('America/New_York');

    const saved = (
      await as(me, 'put', '/notification-preferences')
        .send({
          categories: { reports: { in_app: false, push: false, email: false } },
          quietHours: { enabled: true, start: '21:30', end: '06:15' },
        })
        .expect(200)
    ).body as NotificationPreferences;
    expect(saved.categories.reports).toEqual({ in_app: false, push: false, email: false });
    expect(saved.categories.habits).toEqual({ in_app: true, push: false, email: false });
    expect(saved.quietHours).toEqual({ enabled: true, start: '21:30', end: '06:15' });
    // Quiet hours alone keep the categories.
    const quiet = (
      await as(me, 'put', '/notification-preferences')
        .send({ quietHours: { enabled: false, start: '21:30', end: '06:15' } })
        .expect(200)
    ).body as NotificationPreferences;
    expect(quiet.categories.reports.in_app).toBe(false);
    expect(quiet.quietHours.enabled).toBe(false);

    expect((await make(me, 1)).status).toBe('disabled');
    expect(await db.notification.count({ where: { userId: me.id } })).toBe(0);
    expect((await make(me, 1, { category: 'habits' })).status).toBe('created');

    for (const body of [
      {},
      { categories: { reports: { in_app: true } } },
      { categories: { weather: { in_app: true, push: false, email: false } } },
      { quietHours: { enabled: true, start: '07:00', end: '07:00' } },
      { quietHours: { enabled: true, start: '7:00', end: '08:00' } },
    ]) {
      await as(me, 'put', '/notification-preferences').send(body).expect(400);
    }
    // Writes need the CSRF token.
    await http()
      .put('/api/v1/notification-preferences')
      .set('Cookie', me.cookie)
      .set('Origin', ORIGIN)
      .send({ quietHours: { enabled: false, start: '22:00', end: '07:00' } })
      .expect(403);
  });

  it('quiet hours do not hold back in-app; push and email are recorded as unavailable', async () => {
    const me = await signedUp('quiet', 'UTC');
    await as(me, 'put', '/notification-preferences')
      .send({
        categories: { reports: { in_app: true, push: true, email: true } },
        quietHours: { enabled: true, start: '00:00', end: '23:59' },
      })
      .expect(200);
    const r = await make(me, 1);
    expect(r.status).toBe('created');
    expect(await unread(me)).toBe(1);
    const deliveries = await db.notificationDelivery.findMany({
      where: { notificationId: r.notificationId! },
      orderBy: { channel: 'asc' },
    });
    expect(deliveries.map((d) => [d.channel, d.status, d.reason])).toEqual([
      ['email', 'skipped', 'channel_unavailable'],
      ['in_app', 'delivered', null],
      ['push', 'skipped', 'channel_unavailable'],
    ]);
  });

  it('the purge deletes expired and long-handled notifications only', async () => {
    const me = await signedUp('purge');
    const fresh = await make(me, 1);
    const readOld = await make(me, 2);
    const dismissedOld = await make(me, 3);
    const expired = await make(me, 4);
    const readRecent = await make(me, 5);
    const old = new Date(Date.now() - 31 * DAY_MS);
    await db.notification.update({ where: { id: readOld.notificationId! }, data: { readAt: old } });
    await db.notification.update({
      where: { id: dismissedOld.notificationId! },
      data: { dismissedAt: old },
    });
    await db.notification.update({
      where: { id: expired.notificationId! },
      data: { createdAt: old, expiresAt: new Date(Date.now() - 1000) },
    });
    await db.notification.update({
      where: { id: readRecent.notificationId! },
      data: { readAt: new Date(Date.now() - 2 * DAY_MS) },
    });
    const { NotificationPurgeService } = await import('../src/modules/notifications/index.js');
    const { PrismaService } = await import('../src/database/index.js');
    const purger = new NotificationPurgeService(app.get(PrismaService));
    expect(await purger.purge(new Date(), 1)).toBeGreaterThanOrEqual(3);
    const left = await db.notification.findMany({ where: { userId: me.id }, select: { id: true } });
    expect(left.map((n) => n.id).sort()).toEqual(
      [fresh.notificationId!, readRecent.notificationId!].sort(),
    );
    // Deliveries of purged notifications went with them.
    expect(
      await db.notificationDelivery.count({ where: { notificationId: readOld.notificationId! } }),
    ).toBe(0);
  });

  it('exports preferences, quiet hours, notifications and deliveries', async () => {
    const me = await signedUp('export');
    await as(me, 'put', '/notification-preferences')
      .send({
        categories: { habits: { in_app: true, push: true, email: false } },
        quietHours: { enabled: true, start: '23:00', end: '06:00' },
      })
      .expect(200);
    const created = await make(me, 7, { dedupeKey: 'export-key' });
    await as(me, 'delete', `/notifications/${created.notificationId}`).expect(204);
    const res = await as(me, 'post', '/account/export').send().expect(200);
    const section = res.body.sections.notifications;
    expect(section.quietHours).toEqual({ enabled: true, start: '23:00', end: '06:00' });
    expect(section.preferences).toHaveLength(3);
    expect(section.notifications).toEqual([
      expect.objectContaining({
        id: created.notificationId,
        params: { n: 7 },
        dedupeKey: 'export-key',
        dismissedAt: expect.any(String),
        expiresAt: expect.any(String),
      }),
    ]);
    expect(section.deliveries).toEqual([
      expect.objectContaining({ notificationId: created.notificationId, channel: 'in_app' }),
    ]);
  });

  it('a hard account delete cascades to every notification table', async () => {
    const me = await signedUp('cascade');
    await as(me, 'put', '/notification-preferences')
      .send({
        categories: { tasks: { in_app: true, push: false, email: false } },
        quietHours: { enabled: true, start: '22:00', end: '07:00' },
      })
      .expect(200);
    await make(me, 1);
    await db.user.delete({ where: { id: me.id } });
    expect(await db.notification.count({ where: { userId: me.id } })).toBe(0);
    expect(await db.notificationDelivery.count({ where: { userId: me.id } })).toBe(0);
    expect(await db.notificationPreference.count({ where: { userId: me.id } })).toBe(0);
    expect(await db.notificationSettings.count({ where: { userId: me.id } })).toBe(0);
  });
});
