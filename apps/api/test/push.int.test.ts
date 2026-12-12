import 'reflect-metadata';
import { createPublicKey, verify } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import type { PushDevice, PushDeviceList, PushPayload } from '@habit/shared-types';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';
import { createTestSubscriptionKeys, decryptTestPayload } from '../src/push/testing.js';
import { fromBase64Url, generateVapidKeys, toBase64Url } from '../src/push/web-push-crypto.js';
import { awaitAppReady } from './integration/app-readiness.js';

// Integration (backlog P8-05, ADR-0071): Web Push through the whole app on a real PostgreSQL +
// Redis, with an ephemeral VAPID key pair and a local fake push service (an http server allowed
// only through the test-only `PUSH_TEST_ENDPOINT_ORIGIN`). Covers the subscription endpoints, the
// allow-list, user isolation, delivery through `NotificationService.deliver` (the body decrypts
// with the subscription's private key and the VAPID JWT verifies), 410 → deleted, sessions that
// ended, the export section and the account cascade.
const databaseUrl = inject('integrationDatabaseUrl');
const redisUrl = inject('integrationRedisUrl');
const keyPrefix = inject('integrationRedisKeyPrefix');

const PASSWORD = 'correct horse battery staple';
const ORIGIN = 'http://localhost:3000';

type Method = 'get' | 'post' | 'put' | 'delete';
interface Received {
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

describe('Web Push (whole API on PostgreSQL + Redis + a fake push service)', () => {
  let app: INestApplication;
  let db: PrismaClient;
  let server: Server;
  let pushOrigin = '';
  const received: Received[] = [];
  const vapid = generateVapidKeys();
  let deliver: (deliveryId: string) => Promise<string>;
  let notify: (userId: string, dedupeKey: string) => Promise<string>;
  let seq = 0;
  let ipSeq = 0;
  const freshIp = () => `198.51.100.${(++ipSeq % 250) + 1}`;
  const http = () => request(app.getHttpServer());

  async function signedUp(label: string, locale: 'en' | 'fa' = 'en') {
    const email = `push.${label}.${Date.now()}.${++seq}@example.test`;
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
      .set(
        'User-Agent',
        'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
      )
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
    return req.set(
      'User-Agent',
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36',
    );
  };
  const subscribe = async (who: Signed, path: string, keys = createTestSubscriptionKeys()) => {
    const res = await as(who, 'post', '/push/subscriptions')
      .send({ endpoint: `${pushOrigin}${path}`, expirationTime: null, keys: wire(keys) })
      .expect(200);
    return { device: res.body as PushDevice, keys };
  };
  /** What the browser sends: `toJSON().keys` (the private key stays in the "browser"). */
  const wire = (k: { p256dh: string; auth: string }) => ({ p256dh: k.p256dh, auth: k.auth });
  const pushOn = (who: Signed) =>
    as(who, 'put', '/notification-preferences')
      .send({ categories: { reports: { in_app: true, push: true, email: false } } })
      .expect(200);
  const pushDelivery = async (notificationId: string) =>
    db.notificationDelivery.findFirstOrThrow({ where: { notificationId, channel: 'push' } });

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
        const status = req.url?.includes('gone') ? 410 : req.url?.includes('busy') ? 503 : 201;
        res.writeHead(status).end();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    pushOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    process.env.DATABASE_URL = databaseUrl;
    process.env.REDIS_URL = redisUrl;
    process.env.RATE_LIMIT_PREFIX = `${keyPrefix}push`;
    process.env.TRUST_PROXY = '1';
    process.env.NODE_ENV = 'test';
    process.env.VAPID_PUBLIC_KEY = vapid.publicKey;
    process.env.VAPID_PRIVATE_KEY = vapid.privateKey;
    process.env.VAPID_SUBJECT = 'mailto:push-test@example.test';
    process.env.PUSH_TEST_ENDPOINT_ORIGIN = pushOrigin;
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
    deliver = (id) => service.deliver(id, new Date(), { attempt: 1, maxAttempts: 3 });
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
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await db?.$disconnect();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    for (const name of [
      'TRUST_PROXY',
      'VAPID_PUBLIC_KEY',
      'VAPID_PRIVATE_KEY',
      'VAPID_SUBJECT',
      'PUSH_TEST_ENDPOINT_ORIGIN',
    ]) {
      delete process.env[name];
    }
  });

  it('serves the public key and marks push available in the preferences', async () => {
    const me = await signedUp('key');
    expect((await as(me, 'get', '/push/public-key').expect(200)).body).toEqual({
      available: true,
      publicKey: vapid.publicKey,
    });
    const prefs = (await as(me, 'get', '/notification-preferences').expect(200)).body as {
      channels: { channel: string; available: boolean }[];
    };
    expect(prefs.channels).toContainEqual({ channel: 'push', available: true });
    await http().get('/api/v1/push/public-key').expect(401);
  });

  it('stores a subscription (upsert by endpoint), refuses unknown push services and bad keys', async () => {
    const me = await signedUp('save');
    const keys = createTestSubscriptionKeys();
    for (const endpoint of [
      'https://evil.example/push/1',
      'http://fcm.googleapis.com/fcm/send/1',
      'http://127.0.0.1:1/push/1',
    ]) {
      const res = await as(me, 'post', '/push/subscriptions')
        .send({ endpoint, keys: wire(keys) })
        .expect(400);
      expect(res.body.error.code).toBe('VALIDATION_FAILED');
      expect(res.body.error.details.issues[0]).toMatchObject({
        field: 'body.endpoint',
        code: 'push_service_not_allowed',
      });
    }
    const notOnCurve = fromBase64Url(keys.p256dh);
    notOnCurve[64] = notOnCurve[64]! ^ 1;
    await as(me, 'post', '/push/subscriptions')
      .send({
        endpoint: `${pushOrigin}/push/x`,
        keys: { ...wire(keys), p256dh: toBase64Url(notOnCurve) },
      })
      .expect(400);
    await as(me, 'post', '/push/subscriptions')
      .send({ endpoint: `${pushOrigin}/push/x`, keys: { ...wire(keys), extra: 'no' } })
      .expect(400);

    const { device } = await subscribe(me, '/push/save-1', keys);
    expect(device).toMatchObject({
      client: { browser: 'chrome', os: 'windows', device: 'desktop' },
      pushService: '127.0.0.1',
      current: true,
      lastSuccessAt: null,
      disabled: false,
    });
    const again = await subscribe(me, '/push/save-1');
    expect(again.device.id).toBe(device.id);
    const listed = (await as(me, 'get', '/push/subscriptions').expect(200)).body as PushDeviceList;
    expect(listed.data.map((d) => d.id)).toEqual([device.id]);
    expect(JSON.stringify(listed)).not.toContain('/push/save-1');
    expect(JSON.stringify(listed)).not.toContain(keys.auth);
  });

  it('isolates users: another user’s device is a 404 and never listed', async () => {
    const me = await signedUp('iso-a');
    const other = await signedUp('iso-b');
    const { device } = await subscribe(me, '/push/iso-1');
    expect(
      ((await as(other, 'get', '/push/subscriptions').expect(200)).body as PushDeviceList).data,
    ).toEqual([]);
    await as(other, 'delete', `/push/subscriptions/${device.id}`).expect(404);
    await as(other, 'post', '/push/subscriptions/unsubscribe')
      .send({ endpoint: `${pushOrigin}/push/iso-1` })
      .expect(204);
    expect(await db.pushSubscription.count({ where: { id: device.id } })).toBe(1);
    await as(me, 'delete', '/push/subscriptions/not-a-uuid').expect(400);
    await as(me, 'delete', `/push/subscriptions/${device.id}`).expect(204);
    await as(me, 'delete', `/push/subscriptions/${device.id}`).expect(404);
    const second = await subscribe(me, '/push/iso-2');
    await as(me, 'post', '/push/subscriptions/unsubscribe')
      .send({ endpoint: `${pushOrigin}/push/iso-2` })
      .expect(204);
    expect(await db.pushSubscription.count({ where: { id: second.device.id } })).toBe(0);
  });

  it('delivers an encrypted, VAPID-signed push in the user’s language to the fake push service', async () => {
    const me = await signedUp('deliver', 'fa');
    await pushOn(me);
    const { device, keys } = await subscribe(me, '/push/deliver-1');
    const id = await notify(me.id, `push-deliver-${seq}`);
    const delivery = await pushDelivery(id);
    expect(delivery.status).toBe('queued');
    const before = received.length;
    expect(await deliver(delivery.id)).toBe('delivered');
    const got = received.slice(before);
    expect(got).toHaveLength(1);
    const msg = got[0]!;
    expect(msg.path).toBe('/push/deliver-1');
    expect(msg.headers['content-encoding']).toBe('aes128gcm');
    expect(msg.headers.ttl).toBe('86400');
    expect(msg.headers.urgency).toBe('normal');
    const payload = JSON.parse(decryptTestPayload(msg.body, keys).toString()) as PushPayload;
    expect(payload).toEqual({
      v: 1,
      id,
      title: 'مرور هفتگی شما آماده است',
      body: 'ببینید هفتهٔ گذشته چطور گذشت و قدم‌های بعدی را انتخاب کنید.',
      url: '/fa/reviews',
      lang: 'fa',
      dir: 'rtl',
    });
    const auth = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(
      String(msg.headers.authorization),
    );
    expect(auth).not.toBeNull();
    const [, h, p, s, k] = auth!;
    expect(k).toBe(vapid.publicKey);
    const claims = JSON.parse(fromBase64Url(p!).toString()) as Record<string, unknown>;
    expect(claims).toMatchObject({ aud: pushOrigin, sub: 'mailto:push-test@example.test' });
    expect(claims.exp as number).toBeGreaterThan(Date.now() / 1000);
    expect(claims.exp as number).toBeLessThanOrEqual(Date.now() / 1000 + 24 * 3600);
    const point = fromBase64Url(k!);
    const publicKey = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: toBase64Url(point.subarray(1, 33)),
        y: toBase64Url(point.subarray(33)),
      },
      format: 'jwk',
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${h}.${p}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        fromBase64Url(s!),
      ),
    ).toBe(true);
    expect(await pushDelivery(id)).toMatchObject({ status: 'delivered', reason: null });
    const row = await db.pushSubscription.findUniqueOrThrow({ where: { id: device.id } });
    expect(row.lastSuccessAt).not.toBeNull();
    expect(await deliver(delivery.id)).toBe('not_queued');
  });

  it('410 deletes the subscription; 503 keeps the delivery queued for a retry', async () => {
    const me = await signedUp('gone');
    await pushOn(me);
    const { device } = await subscribe(me, '/push/gone-1');
    const id = await notify(me.id, `push-gone-${seq}`);
    expect(await deliver((await pushDelivery(id)).id)).toBe('skipped');
    expect(await pushDelivery(id)).toMatchObject({
      status: 'skipped',
      reason: 'subscription_gone',
    });
    expect(await db.pushSubscription.count({ where: { id: device.id } })).toBe(0);

    const busy = await subscribe(me, '/push/busy-1');
    const id2 = await notify(me.id, `push-busy-${seq}`);
    const d2 = await pushDelivery(id2);
    await expect(deliver(d2.id)).rejects.toThrow(/push_retry/);
    expect(await pushDelivery(id2)).toMatchObject({ status: 'queued', reason: 'push_retry' });
    const row = await db.pushSubscription.findUniqueOrThrow({ where: { id: busy.device.id } });
    expect(row.failureCount).toBe(1);
  });

  it('a device whose session ended gets nothing and is dropped', async () => {
    const me = await signedUp('signout');
    await pushOn(me);
    const { device } = await subscribe(me, '/push/signout-1');
    await as(me, 'post', '/auth/logout').send().expect(204);
    const id = await notify(me.id, `push-signout-${seq}`);
    const before = received.length;
    expect(await deliver((await pushDelivery(id)).id)).toBe('skipped');
    expect(await pushDelivery(id)).toMatchObject({ reason: 'no_subscription' });
    expect(received.length).toBe(before);
    expect(await db.pushSubscription.count({ where: { id: device.id } })).toBe(0);
  });

  it('exports metadata only and cascades with the account', async () => {
    const me = await signedUp('export');
    const { device, keys } = await subscribe(me, '/push/export-1');
    const res = await as(me, 'post', '/account/export').send().expect(200);
    const section = res.body.sections.notifications as { pushSubscriptions: unknown[] };
    expect(section.pushSubscriptions).toEqual([
      {
        id: device.id,
        client: { browser: 'chrome', os: 'windows', device: 'desktop' },
        pushService: '127.0.0.1',
        createdAt: device.createdAt,
        lastSuccessAt: null,
        failureCount: 0,
        disabledAt: null,
      },
    ]);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('/push/export-1');
    expect(text).not.toContain(keys.p256dh);
    expect(text).not.toContain(keys.auth);
    await db.user.delete({ where: { id: me.id } });
    expect(await db.pushSubscription.count({ where: { id: device.id } })).toBe(0);
  });
});
