import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PUSH_LIMITS } from '@habit/shared-types';
import { pushSubscriptionSaveSchema } from '@habit/shared-validation';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../database/index.js';
import type { PushSendOutcome, WebPushSender } from '../../push/index.js';
import { RetryableChannelError, type NotificationMessage } from './notification-channels.js';
import { PushChannelAdapter } from './push-channel.adapter.js';
import { PUSH_TEMPLATES, renderPushPayload } from './push-payload.js';
import { pushDeviceSchema, pushPublicKeySchema } from './push.schemas.js';

// Unit tests of the Web Push channel (backlog P8-05, ADR-0071): payload rendering in the user's
// language, the copies of the web app's templates, and how send outcomes map to the delivery.

const MESSAGE: NotificationMessage = {
  id: '0192f3a0-0000-7000-8000-000000000001',
  userId: '0192f3a0-0000-7000-8000-00000000aaaa',
  category: 'reports',
  type: 'review.weekly_ready',
  titleKey: 'reviewWeeklyReady.title',
  bodyKey: 'reviewWeeklyReady.body',
  params: {},
  link: '/reviews',
};

describe('push payload (P8-05)', () => {
  it('renders title and body in the user’s language with a locale-prefixed same-origin path', () => {
    expect(renderPushPayload(MESSAGE, 'en')).toEqual({
      v: 1,
      id: MESSAGE.id,
      title: 'Your weekly review is ready',
      body: 'See how last week went and choose your next steps.',
      url: '/en/reviews',
      lang: 'en',
      dir: 'ltr',
    });
    expect(renderPushPayload(MESSAGE, 'fa')).toMatchObject({
      title: 'مرور هفتگی شما آماده است',
      url: '/fa/reviews',
      lang: 'fa',
      dir: 'rtl',
    });
  });

  it('never shows a raw key: unknown keys fall back to the generic title, no body', () => {
    const p = renderPushPayload(
      { ...MESSAGE, titleKey: 'some.future.title', bodyKey: 'some.future.body', link: null },
      'fa',
    );
    expect(p).toMatchObject({ title: 'اعلان', body: null, url: '/fa/notifications' });
  });

  it('interpolates parameters (numbers in the locale’s digits) and stays within the size budget', () => {
    const original = PUSH_TEMPLATES.fa['reviewWeeklyReady.title'];
    PUSH_TEMPLATES.fa['test.count'] = '{count} مورد — {name}';
    try {
      const p = renderPushPayload(
        { ...MESSAGE, titleKey: 'test.count', params: { count: 12, name: 'x' } },
        'fa',
      );
      expect(p.title).toBe('۱۲ مورد — x');
      const huge = renderPushPayload(
        { ...MESSAGE, titleKey: 'test.count', params: { count: 1, name: 'ب'.repeat(2000) } },
        'fa',
      );
      expect(Buffer.byteLength(JSON.stringify(huge))).toBeLessThanOrEqual(
        PUSH_LIMITS.payloadMaxBytes,
      );
    } finally {
      delete PUSH_TEMPLATES.fa['test.count'];
      expect(PUSH_TEMPLATES.fa['reviewWeeklyReady.title']).toBe(original);
    }
  });

  it('the server copies equal the web app’s notifications.templates (en and fa)', () => {
    for (const locale of ['en', 'fa'] as const) {
      const file = join(
        import.meta.dirname,
        '../../../../web/lib/i18n/messages',
        `${locale}.json`,
      );
      const messages = JSON.parse(readFileSync(file, 'utf8')) as {
        notifications: { fallbackTitle: string; templates: Record<string, Record<string, string>> };
      };
      const web: Record<string, string> = { fallbackTitle: messages.notifications.fallbackTitle };
      for (const [key, parts] of Object.entries(messages.notifications.templates)) {
        for (const [part, text] of Object.entries(parts)) web[`${key}.${part}`] = text;
      }
      expect(PUSH_TEMPLATES[locale]).toEqual(web);
    }
  });
});

describe('push channel outcomes (P8-05)', () => {
  function setup(outcomes: PushSendOutcome[], subs = outcomes.length) {
    const rows = Array.from({ length: subs }, (_, i) => ({
      id: `s${i}`,
      endpoint: `https://fcm.googleapis.com/fcm/send/${i}`,
      p256dh: 'k',
      auth: 'a',
      failureCount: 4,
    }));
    const prisma = {
      pushSubscription: {
        findMany: vi.fn(async () => rows),
        updateMany: vi.fn(async () => ({ count: 1 })),
        deleteMany: vi.fn(async () => ({ count: 1 })),
      },
      userPreference: { findUnique: vi.fn(async () => ({ locale: 'fa' })) },
    };
    let i = 0;
    const sender = {
      available: true,
      send: vi.fn(async () => ({ outcome: outcomes[i++]!, status: null })),
    };
    const adapter = new PushChannelAdapter(
      prisma as unknown as PrismaService,
      sender as unknown as WebPushSender,
    );
    return { adapter, prisma, sender };
  }

  it('no device → skipped (no_subscription)', async () => {
    const { adapter } = setup([], 0);
    await expect(adapter.send(MESSAGE)).resolves.toEqual({
      status: 'skipped',
      reason: 'no_subscription',
    });
  });

  it('one accepted is enough; gone subscriptions are deleted', async () => {
    const { adapter, prisma, sender } = setup(['gone', 'delivered']);
    await expect(adapter.send(MESSAGE)).resolves.toEqual({ status: 'delivered' });
    expect(prisma.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: 's0' } });
    const [, payload, options] = sender.send.mock.calls[0] as unknown as [
      unknown,
      Buffer,
      { topic: string; ttlSeconds: number },
    ];
    expect(JSON.parse(payload.toString())).toMatchObject({ lang: 'fa', url: '/fa/reviews' });
    expect(options.topic).toMatch(/^[0-9a-f]{32}$/);
  });

  it('429/5xx everywhere → retryable; 413 → failed; repeated failures disable the device', async () => {
    await expect(setup(['retry', 'gone']).adapter.send(MESSAGE)).rejects.toBeInstanceOf(
      RetryableChannelError,
    );
    const tooLarge = setup(['too_large']);
    await expect(tooLarge.adapter.send(MESSAGE)).resolves.toEqual({
      status: 'failed',
      reason: 'payload_too_large',
    });
    expect(tooLarge.prisma.pushSubscription.updateMany).toHaveBeenCalledWith({
      where: { id: 's0' },
      data: { failureCount: 5, disabledAt: expect.any(Date) },
    });
    await expect(setup(['blocked']).adapter.send(MESSAGE)).resolves.toEqual({
      status: 'skipped',
      reason: 'subscription_gone',
    });
    await expect(setup(['rejected']).adapter.send(MESSAGE)).resolves.toEqual({
      status: 'failed',
      reason: 'push_rejected',
    });
  });
});

describe('push schemas mirror shared-types (P8-05)', () => {
  it('a device and the public key parse; a subscription body follows PushSubscription.toJSON()', () => {
    const device = {
      id: '0192f3a0-0000-7000-8000-000000000002',
      client: { browser: 'chrome', os: 'android', device: 'mobile' },
      pushService: 'fcm.googleapis.com',
      current: true,
      createdAt: '2026-12-04T10:00:00.000Z',
      lastSuccessAt: null,
      disabled: false,
    };
    expect(pushDeviceSchema.parse(device)).toEqual(device);
    expect(pushPublicKeySchema.parse({ available: false, publicKey: null })).toBeTruthy();
    const body = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      expirationTime: null,
      keys: { p256dh: 'B'.repeat(87), auth: 'A'.repeat(22) },
    };
    expect(pushSubscriptionSaveSchema.parse(body)).toEqual(body);
    expect(() =>
      pushSubscriptionSaveSchema.parse({ ...body, keys: { ...body.keys, extra: 1 } }),
    ).toThrow();
    expect(() => pushSubscriptionSaveSchema.parse({ ...body, endpoint: 'ftp://x/y' })).toThrow();
  });
});
