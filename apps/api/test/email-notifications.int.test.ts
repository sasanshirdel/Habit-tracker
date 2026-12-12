import 'reflect-metadata';
import type { INestApplication } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import type * as MailApi from '../src/mail/index.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P8-06, ADR-0072): notification emails through the whole app on a real
// PostgreSQL + Redis. The API raises a notification (`NotificationService.notify`), the worker
// (`WorkerModule`) runs `notifications.deliver` and "sends" through an in-memory transport. Covers
// the localized message and its headers, the unverified skip, the per-category preference, the
// public unsubscribe check / one-click POST, tokens for another user, category or key, and user
// isolation.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';
const SECRET = 'integration-email-secret-0123456789-abcdefghij';

describe('Email notifications (whole API + worker on PostgreSQL + Redis)', () => {
  let app: INestApplication;
  let worker: TestingModule;
  let db: PrismaClient;
  let mail: InstanceType<typeof MailApi.MemoryMailTransport>;
  let notify: (userId: string, dedupeKey: string) => Promise<string>;
  let sign: (userId: string, category: 'reports' | 'habits', secret?: string) => string;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, locale: 'en' | 'fa', verified = true) {
    const email = `mailnote.${label}.${Date.now()}.${++seq}@example.test`;
    await http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD, locale, timezone: 'Asia/Tehran' })
      .expect(202);
    const res = await http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', freshIp())
      .set('Origin', ORIGIN)
      .send({ email, password: PASSWORD })
      .expect(200);
    const cookie = (res.headers['set-cookie'] as unknown as string[])[0]!.split(';')[0]!;
    const { id } = await db.user.findUniqueOrThrow({ where: { email }, select: { id: true } });
    if (verified) await db.user.update({ where: { id }, data: { emailVerifiedAt: new Date() } });
    return { id, email, cookie, csrf: res.body.csrfToken as string };
  }
  type Signed = Awaited<ReturnType<typeof signedUp>>;

  const as = (who: Signed, method: 'get' | 'put', path: string) => {
    const req = http()[method](`/api/v1${path}`).set('Cookie', who.cookie).set('Origin', ORIGIN);
    return method === 'get' ? req : req.set('X-CSRF-Token', who.csrf);
  };
  const emailOn = (who: Signed) =>
    as(who, 'put', '/notification-preferences')
      .send({
        categories: {
          reports: { in_app: true, push: false, email: true },
          habits: { in_app: true, push: false, email: true },
        },
      })
      .expect(200);
  const delivery = (notificationId: string) =>
    db.notificationDelivery.findFirstOrThrow({ where: { notificationId, channel: 'email' } });
  async function settled(notificationId: string) {
    for (let i = 0; i < 400; i++) {
      const d = await delivery(notificationId);
      if (d.status !== 'queued') return d;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('email delivery still queued');
  }
  /** Notification emails to `address` (sign-up also sends a verification email). */
  const notes = (address: string) =>
    mail.to(address).filter((m) => m.template === 'notifications.email');
  const unsubscribeUrl = (token: string) =>
    `/api/v1/notifications/unsubscribe?token=${encodeURIComponent(token)}`;

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}mailnote`;
    process.env.TRUST_PROXY = '1';
    process.env.EMAIL_NOTIFICATIONS_SECRET = SECRET;
    process.env.WEB_APP_URL = 'http://127.0.0.1:3100';
    process.env.API_PUBLIC_URL = 'http://127.0.0.1:4100';
    const { AppModule } = await import('../src/app.module.js');
    const { createApp } = await import('../src/app.factory.js');
    const { JsonLogger } = await import('../src/common/logging/json-logger.js');
    const mailApi = await import('../src/mail/index.js');
    const { WorkerModule } = await import('../src/worker/index.js');
    const notifications = await import('../src/modules/notifications/index.js');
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
    mail = new mailApi.MemoryMailTransport();
    worker = await Test.createTestingModule({ imports: [WorkerModule] })
      .overrideProvider(mailApi.MAIL_TRANSPORT)
      .useValue(mail)
      .compile();
    worker.useLogger(logger);
    await worker.init();
    const service = app.get(notifications.NotificationService);
    notify = async (userId, dedupeKey) => {
      const r = await service.notify(userId, {
        category: 'reports',
        type: 'review.weekly_ready',
        titleKey: 'reviewWeeklyReady.title',
        bodyKey: 'reviewWeeklyReady.body',
        link: '/reviews',
        dedupeKey,
      });
      expect(r.status).toBe('created');
      return r.notificationId!;
    };
    sign = (userId, category, secret = SECRET) =>
      notifications.signUnsubscribeToken(secret, { userId, category });
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  afterAll(async () => {
    const { shutdownWorker } = await import('../src/worker/index.js');
    if (worker) await shutdownWorker(worker);
    await app?.close();
    await db?.$disconnect();
    for (const key of [
      'TRUST_PROXY',
      'EMAIL_NOTIFICATIONS_SECRET',
      'WEB_APP_URL',
      'API_PUBLIC_URL',
    ]) {
      delete process.env[key];
    }
  });

  it('settings report email available, and whether the address is verified', async () => {
    const verified = await signedUp('prefs', 'en');
    const unverified = await signedUp('prefs-unverified', 'en', false);
    const a = await as(verified, 'get', '/notification-preferences').expect(200);
    expect(a.body.channels).toContainEqual({ channel: 'email', available: true });
    expect(a.body.emailVerified).toBe(true);
    const b = await as(unverified, 'get', '/notification-preferences').expect(200);
    expect(b.body.emailVerified).toBe(false);
  });

  it('a verified fa user gets one RTL email with the one-click headers; the delivery is recorded', async () => {
    const user = await signedUp('fa', 'fa');
    await emailOn(user);
    const id = await notify(user.id, `mail-fa-${seq}`);
    const d = await settled(id);
    expect(d).toMatchObject({ status: 'delivered', reason: null });
    const [sent, ...more] = notes(user.email);
    expect(more).toHaveLength(0);
    expect(sent).toMatchObject({ locale: 'fa', template: 'notifications.email' });
    expect(sent!.subject).toBe('مرور هفتگی شما آماده است');
    expect(sent!.html).toContain('<html lang="fa" dir="rtl">');
    expect(sent!.html).toContain('href="http://127.0.0.1:3100/fa/reviews"');
    expect(sent!.headers).toMatchObject({
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    expect(sent!.headers!['List-Unsubscribe']).toMatch(
      /^<http:\/\/127\.0\.0\.1:4100\/api\/v1\/notifications\/unsubscribe\?token=[A-Za-z0-9_.%-]+>$/,
    );
  });

  it('an unverified address is skipped (`email_unverified`) and nothing is sent', async () => {
    const user = await signedUp('unverified', 'en', false);
    await emailOn(user);
    const id = await notify(user.id, `mail-unverified-${seq}`);
    expect(await settled(id)).toMatchObject({ status: 'skipped', reason: 'email_unverified' });
    expect(notes(user.email)).toHaveLength(0);
  });

  it('the emailed link: GET checks, one-click POST turns that category’s email off; idempotent', async () => {
    const user = await signedUp('unsub', 'en');
    await emailOn(user);
    const id = await notify(user.id, `mail-unsub-${seq}`);
    await settled(id);
    const [sent] = notes(user.email);
    const header = sent!.headers!['List-Unsubscribe']!;
    const path = new URL(header.slice(1, -1)).pathname + new URL(header.slice(1, -1)).search;

    const check = await http().get(path).set('X-Forwarded-For', freshIp()).expect(200);
    expect(check.body).toEqual({ category: 'reports', channel: 'email' });
    let prefs = await as(user, 'get', '/notification-preferences').expect(200);
    expect(prefs.body.categories.reports.email).toBe(true);

    // RFC 8058: the mailbox provider POSTs form data, no cookie, no Origin, no CSRF token.
    const one = await http()
      .post(path)
      .set('X-Forwarded-For', freshIp())
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send('List-Unsubscribe=One-Click')
      .expect(200);
    expect(one.body).toEqual({ category: 'reports', channel: 'email' });
    prefs = await as(user, 'get', '/notification-preferences').expect(200);
    expect(prefs.body.categories.reports).toEqual({ in_app: true, push: false, email: false });
    expect(prefs.body.categories.habits.email).toBe(true);
    await http().post(path).set('X-Forwarded-For', freshIp()).expect(200);

    // The next notification of that category sends no email.
    const next = await notify(user.id, `mail-unsub-next-${seq}`);
    await expect(
      db.notificationDelivery.count({ where: { notificationId: next, channel: 'email' } }),
    ).resolves.toBe(0);
    expect(notes(user.email)).toHaveLength(1);
  });

  it('a token only touches its own user and category; tampered, foreign-key or junk tokens are refused', async () => {
    const alice = await signedUp('alice', 'en');
    const bob = await signedUp('bob', 'en');
    await emailOn(alice);
    await emailOn(bob);
    // Bob's habits token turns off Bob's habits email only.
    await http()
      .post(unsubscribeUrl(sign(bob.id, 'habits')))
      .set('X-Forwarded-For', freshIp())
      .expect(200);
    const a = await as(alice, 'get', '/notification-preferences').expect(200);
    expect(a.body.categories.habits.email).toBe(true);
    expect(a.body.categories.reports.email).toBe(true);
    const b = await as(bob, 'get', '/notification-preferences').expect(200);
    expect(b.body.categories.habits.email).toBe(false);
    expect(b.body.categories.reports.email).toBe(true);

    const good = sign(alice.id, 'reports');
    const [payload, signature] = good.split('.') as [string, string];
    const swapped = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), u: bob.id }),
    ).toString('base64url');
    for (const token of [
      `${swapped}.${signature}`,
      sign(alice.id, 'reports', `${SECRET}-other-key`),
      'not-a-token',
    ]) {
      for (const method of ['get', 'post'] as const) {
        const res = await http()[method](unsubscribeUrl(token)).set('X-Forwarded-For', freshIp());
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_TOKEN');
      }
    }
    await http()
      .post('/api/v1/notifications/unsubscribe')
      .set('X-Forwarded-For', freshIp())
      .expect(400);
    const after = await as(alice, 'get', '/notification-preferences').expect(200);
    expect(after.body.categories.reports.email).toBe(true);
    const bobAfter = await as(bob, 'get', '/notification-preferences').expect(200);
    expect(bobAfter.body.categories.reports.email).toBe(true);
  });

  it('a deleted account’s link no longer works', async () => {
    const user = await signedUp('deleted', 'en');
    await db.user.update({ where: { id: user.id }, data: { deletedAt: new Date() } });
    const res = await http()
      .post(unsubscribeUrl(sign(user.id, 'reports')))
      .set('X-Forwarded-For', freshIp());
    expect(res.status).toBe(400);
  });
});
