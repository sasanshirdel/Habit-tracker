import 'reflect-metadata';
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_LIMITS,
  type NotificationChannel,
} from '@habit/shared-types';
import {
  NOTIFICATION_CATEGORY_VALUES,
  NOTIFICATION_CHANNEL_VALUES,
  NOTIFICATION_VALIDATION_LIMITS,
  notificationInputSchema,
  notificationLinkSchema,
  notificationListQuerySchema,
  notificationPreferencesSaveSchema,
} from '@habit/shared-validation';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../../database/index.js';
import type { QueueProducer } from '../../queue/queue-producer.service.js';
import {
  ChannelUnavailableError,
  InAppChannelAdapter,
  RetryableChannelError,
  type NotificationChannelAdapter,
} from './notification-channels.js';
import { NOTIFICATION_DELIVER_JOB, NOTIFICATIONS_PURGE_SCHEDULE } from './notification-jobs.js';
import {
  DEFAULT_CHANNELS,
  localMinuteAt,
  quietHoursEnd,
  resolvePreferences,
  toMinute,
  toQuietHours,
  toReminderSettings,
} from './notification-policy.js';
import { NotificationService, toNotification } from './notification.service.js';
import { notificationPreferencesSchema, notificationSchema } from './notifications.schemas.js';

// Unit tests of notifications (backlog P8-04, ADR-0070): the preference matrix, quiet hours in
// IANA zones (midnight crossing, DST), input rules (links, keys, params), the channel adapters,
// and `notify` / `deliver` against an in-memory Prisma double. Endpoints, dedupe uniqueness,
// isolation, purge, export and cascade run on PostgreSQL in `test/notifications.int.test.ts`.

const QUIET = { enabled: true, start: '22:00', end: '07:00' };

describe('preference resolution', () => {
  it('defaults to in-app on, push and email off, for every category', () => {
    const m = resolvePreferences([]);
    expect(Object.keys(m)).toEqual([...NOTIFICATION_CATEGORIES]);
    for (const c of NOTIFICATION_CATEGORIES) expect(m[c]).toEqual(DEFAULT_CHANNELS);
    expect(DEFAULT_CHANNELS).toEqual({ in_app: true, push: false, email: false });
  });

  it('overlays stored choices and ignores unknown categories or channels', () => {
    const m = resolvePreferences([
      { category: 'reports', channel: 'in_app', enabled: false },
      { category: 'habits', channel: 'push', enabled: true },
      { category: 'weather', channel: 'in_app', enabled: false },
      { category: 'tasks', channel: 'sms', enabled: true },
    ]);
    expect(m.reports).toEqual({ in_app: false, push: false, email: false });
    expect(m.habits).toEqual({ in_app: true, push: true, email: false });
    expect(m.tasks).toEqual(DEFAULT_CHANNELS);
  });

  it('reads stored quiet hours, or the default window switched off', () => {
    expect(toQuietHours(null)).toEqual({ enabled: false, start: '22:00', end: '07:00' });
    expect(
      toQuietHours({ quietHoursEnabled: true, quietStartMinute: 75, quietEndMinute: 1439 }),
    ).toEqual({ enabled: true, start: '01:15', end: '23:59' });
    expect(toMinute('00:00')).toBe(0);
    expect(() => toMinute('24:00')).toThrow(RangeError);
  });
});

describe('quiet hours', () => {
  const at = (iso: string) => new Date(iso);

  it('is null when off, outside the window, or start equals end', () => {
    expect(quietHoursEnd(at('2026-12-04T20:00:00Z'), { ...QUIET, enabled: false }, 'UTC')).toBe(
      null,
    );
    expect(quietHoursEnd(at('2026-12-04T12:00:00Z'), QUIET, 'UTC')).toBe(null);
    expect(
      quietHoursEnd(
        at('2026-12-04T12:00:00Z'),
        { enabled: true, start: '09:00', end: '09:00' },
        'UTC',
      ),
    ).toBe(null);
  });

  it('a window crossing midnight ends tomorrow before midnight and today after it', () => {
    // Tehran is UTC+03:30. 23:30 local on Dec 4 = 20:00Z → ends 07:00 local Dec 5 = 03:30Z.
    expect(quietHoursEnd(at('2026-12-04T20:00:00Z'), QUIET, 'Asia/Tehran')?.toISOString()).toBe(
      '2026-12-05T03:30:00.000Z',
    );
    // 02:00 local on Dec 5 = 22:30Z Dec 4 → ends 07:00 local Dec 5.
    expect(quietHoursEnd(at('2026-12-04T22:30:00Z'), QUIET, 'Asia/Tehran')?.toISOString()).toBe(
      '2026-12-05T03:30:00.000Z',
    );
    // Exactly at the end (07:00 local) the window is over; exactly at the start it has begun.
    expect(quietHoursEnd(at('2026-12-05T03:30:00Z'), QUIET, 'Asia/Tehran')).toBe(null);
    expect(quietHoursEnd(at('2026-12-04T18:30:00Z'), QUIET, 'Asia/Tehran')?.toISOString()).toBe(
      '2026-12-05T03:30:00.000Z',
    );
  });

  it('a daytime window ends the same local day', () => {
    const q = { enabled: true, start: '13:00', end: '15:30' };
    expect(quietHoursEnd(at('2026-07-01T18:00:00Z'), q, 'America/New_York')?.toISOString()).toBe(
      '2026-07-01T19:30:00.000Z',
    );
  });

  it('the same wall-clock window maps to different instants in different zones', () => {
    const now = at('2026-12-04T23:00:00Z'); // 18:00 New York, 02:30 Tehran (Dec 5)
    expect(quietHoursEnd(now, QUIET, 'America/New_York')).toBe(null);
    expect(quietHoursEnd(now, QUIET, 'Asia/Tehran')?.toISOString()).toBe(
      '2026-12-05T03:30:00.000Z',
    );
  });

  it('handles a DST change inside the window (New York, spring forward 2027-03-14)', () => {
    // 23:00 EST on Mar 13 = 04:00Z Mar 14; the window ends 07:00 EDT (UTC−4) = 11:00Z.
    expect(
      quietHoursEnd(at('2027-03-14T04:00:00Z'), QUIET, 'America/New_York')?.toISOString(),
    ).toBe('2027-03-14T11:00:00.000Z');
    // An end time that does not exist that night (02:30) moves forward by the gap (03:30 EDT).
    const q = { enabled: true, start: '01:00', end: '02:30' };
    expect(quietHoursEnd(at('2027-03-14T06:30:00Z'), q, 'America/New_York')?.toISOString()).toBe(
      '2027-03-14T07:30:00.000Z',
    );
  });

  it('reads local minutes in the zone', () => {
    expect(localMinuteAt(at('2026-12-04T20:31:00Z'), 'Asia/Tehran')).toBe(0 * 60 + 1);
    expect(localMinuteAt(at('2026-12-04T20:31:00Z'), 'UTC')).toBe(20 * 60 + 31);
  });
});

describe('input rules (shared-validation)', () => {
  it('repeats the shared-types lists and limits', () => {
    expect([...NOTIFICATION_CATEGORY_VALUES]).toEqual([...NOTIFICATION_CATEGORIES]);
    expect([...NOTIFICATION_CHANNEL_VALUES]).toEqual([...NOTIFICATION_CHANNELS]);
    for (const [k, v] of Object.entries(NOTIFICATION_VALIDATION_LIMITS)) {
      expect(NOTIFICATION_LIMITS[k as keyof typeof NOTIFICATION_LIMITS]).toBe(v);
    }
  });

  it('accepts only in-app paths as links (no open redirect)', () => {
    for (const ok of ['/reviews', '/habits/0192f3a0-0000-7000-8000-000000000000', '/']) {
      expect(notificationLinkSchema.safeParse(ok).success).toBe(true);
    }
    for (const bad of [
      '//evil.example',
      'https://evil.example',
      'javascript:alert(1)',
      '/a/../b',
      '/reviews?x=1',
      '/reviews#top',
      'reviews',
      '/a\\b',
    ]) {
      expect(notificationLinkSchema.safeParse(bad).success, bad).toBe(false);
    }
  });

  it('validates producer input: keys, params, dedupe', () => {
    const ok = notificationInputSchema.parse({
      category: 'reports',
      type: 'review.weekly_ready',
      titleKey: 'reviewWeeklyReady.title',
    });
    expect(ok).toMatchObject({ bodyKey: null, params: {}, link: null, dedupeKey: null });
    expect(
      notificationInputSchema.safeParse({ ...ok, titleKey: 'Title with spaces' }).success,
    ).toBe(false);
    expect(notificationInputSchema.safeParse({ ...ok, category: 'weather' }).success).toBe(false);
    const many = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`p${i}`, i]));
    expect(notificationInputSchema.safeParse({ ...ok, params: many }).success).toBe(false);
    expect(
      notificationInputSchema.safeParse({ ...ok, params: { name: 'x'.repeat(201) } }).success,
    ).toBe(false);
    expect(notificationInputSchema.safeParse({ ...ok, params: { n: { deep: 1 } } }).success).toBe(
      false,
    );
  });

  it('validates the preference body and the list query', () => {
    expect(notificationPreferencesSaveSchema.safeParse({}).success).toBe(false);
    expect(
      notificationPreferencesSaveSchema.safeParse({
        categories: { reports: { in_app: false, push: false, email: false } },
      }).success,
    ).toBe(true);
    expect(
      notificationPreferencesSaveSchema.safeParse({
        categories: { reports: { in_app: false } },
      }).success,
    ).toBe(false);
    expect(
      notificationPreferencesSaveSchema.safeParse({
        quietHours: { enabled: true, start: '22:00', end: '22:00' },
      }).success,
    ).toBe(false);
    expect(
      notificationPreferencesSaveSchema.safeParse({
        quietHours: { enabled: true, start: '25:00', end: '07:00' },
      }).success,
    ).toBe(false);
    expect(notificationListQuerySchema.parse({})).toEqual({ limit: 20, unread: false });
    expect(notificationListQuerySchema.parse({ unread: 'true', limit: '5' })).toEqual({
      limit: 5,
      unread: true,
    });
    expect(notificationListQuerySchema.safeParse({ limit: '51' }).success).toBe(false);
  });
});

describe('channel adapters', () => {
  it('in-app is available and sends nothing', async () => {
    expect(new InAppChannelAdapter()).toMatchObject({ channel: 'in_app', available: true });
    await expect(new InAppChannelAdapter().send()).resolves.toBeUndefined();
  });

  it('the purge runs daily at a minute no other job uses', () => {
    expect(NOTIFICATIONS_PURGE_SCHEDULE).toMatchObject({
      id: 'notifications.purge-daily',
      cron: '5 1 * * *',
    });
  });
});

/** A small in-memory stand-in for the Prisma calls `notify` and `deliver` make. */
function fakeDb(
  options: {
    prefs?: { category: string; channel: string; enabled: boolean }[];
    quiet?: { quietHoursEnabled: boolean; quietStartMinute: number; quietEndMinute: number };
    timezone?: string;
    deleted?: boolean;
    missing?: boolean;
  } = {},
) {
  const notifications: Record<string, unknown>[] = [];
  const deliveries: Record<string, unknown>[] = [];
  let seq = 0;
  const id = () => `0192f3a0-0000-7000-8000-${String(++seq).padStart(12, '0')}`;
  const db = {
    user: {
      findUnique: vi.fn(() =>
        Promise.resolve(
          options.missing
            ? null
            : {
                deletedAt: options.deleted ? new Date() : null,
                preference: { timezone: options.timezone ?? 'UTC' },
              },
        ),
      ),
    },
    notificationPreference: {
      findMany: vi.fn(({ where }: { where: { category: string } }) =>
        Promise.resolve((options.prefs ?? []).filter((p) => p.category === where.category)),
      ),
    },
    notificationSettings: { findUnique: vi.fn(() => Promise.resolve(options.quiet ?? null)) },
    notification: {
      createManyAndReturn: vi.fn(({ data }: { data: Record<string, unknown>[] }) => {
        const row = data[0]!;
        const dup =
          row.dedupeKey !== null &&
          notifications.some((n) => n.userId === row.userId && n.dedupeKey === row.dedupeKey);
        if (dup) return Promise.resolve([]);
        const stored = { ...row, id: id() };
        notifications.push(stored);
        return Promise.resolve([{ id: stored.id }]);
      }),
    },
    notificationDelivery: {
      create: vi.fn(({ data }: { data: Record<string, unknown> }) => {
        const stored = { ...data, id: id() };
        deliveries.push(stored);
        return Promise.resolve(stored);
      }),
      update: vi.fn(({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const d = deliveries.find((x) => x.id === where.id)!;
        Object.assign(d, data);
        return Promise.resolve(d);
      }),
      findUnique: vi.fn(({ where }: { where: { id: string } }) => {
        const d = deliveries.find((x) => x.id === where.id);
        if (!d) return Promise.resolve(null);
        const n = notifications.find((x) => x.id === d.notificationId)!;
        return Promise.resolve({ ...d, notification: n });
      }),
    },
    $transaction: vi.fn((work: (tx: unknown) => Promise<unknown>) => work(db)),
  };
  return { db, notifications, deliveries };
}

/** Push without VAPID keys (P8-05): unavailable, like the P8-04 stub. */
class UnavailablePushAdapter implements NotificationChannelAdapter {
  readonly channel = 'push' as const;
  readonly available = false;
  send(): Promise<void> {
    return Promise.reject(new ChannelUnavailableError('push'));
  }
}

/** Email without `EMAIL_NOTIFICATIONS_SECRET` (P8-06): unavailable. */
class UnavailableEmailAdapter implements NotificationChannelAdapter {
  readonly channel = 'email' as const;
  readonly available = false;
  send(): Promise<void> {
    return Promise.reject(new ChannelUnavailableError('email'));
  }
}

class FakeAvailableAdapter implements NotificationChannelAdapter {
  readonly available = true;
  readonly sent: string[] = [];
  fail = false;
  constructor(readonly channel: NotificationChannel) {}
  send(message: { id: string }): Promise<void> {
    if (this.fail) return Promise.reject(new Error('provider down'));
    this.sent.push(message.id);
    return Promise.resolve();
  }
}

const INPUT = {
  category: 'reports' as const,
  type: 'review.weekly_ready',
  titleKey: 'reviewWeeklyReady.title',
  bodyKey: 'reviewWeeklyReady.body',
  link: '/reviews',
  dedupeKey: 'review:weekly:2026-11-23',
};
const USER = '0192f3a0-0000-7000-8000-00000000aaaa';

function service(
  db: ReturnType<typeof fakeDb>['db'],
  adapters: NotificationChannelAdapter[] = [
    new InAppChannelAdapter(),
    new UnavailablePushAdapter(),
    new UnavailableEmailAdapter(),
  ],
  queue?: Partial<QueueProducer>,
) {
  return new NotificationService(
    db as unknown as PrismaService,
    adapters,
    queue as QueueProducer | undefined,
  );
}

describe('NotificationService.notify', () => {
  it('stores in-app as delivered and records push / email as skipped when the user wants them', async () => {
    const { db, notifications, deliveries } = fakeDb({
      prefs: [
        { category: 'reports', channel: 'push', enabled: true },
        { category: 'reports', channel: 'email', enabled: true },
      ],
    });
    const now = new Date('2026-12-04T10:00:00Z');
    const result = await service(db).notify(USER, INPUT, { now });
    expect(result.status).toBe('created');
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ dismissedAt: null, createdAt: now });
    expect(notifications[0]!.expiresAt).toEqual(new Date('2027-03-04T10:00:00Z'));
    expect(deliveries.map((d) => [d.channel, d.status, d.reason ?? null])).toEqual([
      ['in_app', 'delivered', null],
      ['push', 'skipped', 'channel_unavailable'],
      ['email', 'skipped', 'channel_unavailable'],
    ]);
  });

  it('de-duplicates by key: the second notify stores nothing', async () => {
    const { db, notifications, deliveries } = fakeDb();
    const s = service(db);
    expect((await s.notify(USER, INPUT)).status).toBe('created');
    expect(await s.notify(USER, INPUT)).toEqual({ status: 'duplicate', notificationId: null });
    expect(notifications).toHaveLength(1);
    expect(deliveries).toHaveLength(1);
    // Without a dedupe key every notify stores a new one.
    await s.notify(USER, { ...INPUT, dedupeKey: null });
    await s.notify(USER, { ...INPUT, dedupeKey: null });
    expect(notifications).toHaveLength(3);
  });

  it('stores nothing when every channel of the category is off, or the user is gone', async () => {
    const off = fakeDb({ prefs: [{ category: 'reports', channel: 'in_app', enabled: false }] });
    expect((await service(off.db).notify(USER, INPUT)).status).toBe('disabled');
    expect(off.notifications).toHaveLength(0);
    // Another category is unaffected.
    expect((await service(off.db).notify(USER, { ...INPUT, category: 'habits' })).status).toBe(
      'created',
    );
    expect((await service(fakeDb({ deleted: true }).db).notify(USER, INPUT)).status).toBe(
      'no_user',
    );
    expect((await service(fakeDb({ missing: true }).db).notify(USER, INPUT)).status).toBe(
      'no_user',
    );
  });

  it('stores the row hidden when in-app is off but another channel is on', async () => {
    const { db, notifications, deliveries } = fakeDb({
      prefs: [
        { category: 'reports', channel: 'in_app', enabled: false },
        { category: 'reports', channel: 'email', enabled: true },
      ],
    });
    const now = new Date('2026-12-04T10:00:00Z');
    await service(db).notify(USER, INPUT, { now });
    expect(notifications[0]!.dismissedAt).toEqual(now);
    expect(deliveries.map((d) => d.channel)).toEqual(['email']);
  });

  it('quiet hours never hold back in-app; an available channel is queued until they end', async () => {
    const { db, deliveries } = fakeDb({
      prefs: [{ category: 'reports', channel: 'push', enabled: true }],
      quiet: { quietHoursEnabled: true, quietStartMinute: 22 * 60, quietEndMinute: 7 * 60 },
      timezone: 'Asia/Tehran',
    });
    const enqueue = vi.fn(() => Promise.resolve({ id: 'j', name: 'n', queue: 'system' as const }));
    const push = new FakeAvailableAdapter('push');
    const s = service(db, [new InAppChannelAdapter(), push, new UnavailableEmailAdapter()], {
      enqueue,
    } as Partial<QueueProducer>);
    const now = new Date('2026-12-04T20:00:00Z'); // 23:30 in Tehran
    await s.notify(USER, INPUT, { now });
    const inApp = deliveries.find((d) => d.channel === 'in_app')!;
    const queued = deliveries.find((d) => d.channel === 'push')!;
    expect(inApp).toMatchObject({ status: 'delivered', scheduledAt: now });
    expect(queued).toMatchObject({
      status: 'queued',
      scheduledAt: new Date('2026-12-05T03:30:00Z'),
    });
    expect(enqueue).toHaveBeenCalledWith(
      NOTIFICATION_DELIVER_JOB,
      { deliveryId: queued.id },
      { jobId: `notification-delivery-${String(queued.id)}`, delayMs: 7.5 * 3_600_000 },
    );
    // The job delivers through the adapter, once.
    expect(await s.deliver(queued.id as string)).toBe('delivered');
    expect(push.sent).toHaveLength(1);
    expect(await s.deliver(queued.id as string)).toBe('not_queued');
    expect(push.sent).toHaveLength(1);
  });

  it('marks a delivery failed when the queue or the adapter fails', async () => {
    const { db, deliveries } = fakeDb({
      prefs: [{ category: 'reports', channel: 'push', enabled: true }],
    });
    const push = new FakeAvailableAdapter('push');
    const down = service(db, [new InAppChannelAdapter(), push], {
      enqueue: vi.fn(() => Promise.reject(new Error('redis down'))),
    } as Partial<QueueProducer>);
    await down.notify(USER, INPUT);
    expect(deliveries.find((d) => d.channel === 'push')).toMatchObject({
      status: 'failed',
      reason: 'queue_unavailable',
    });

    const second = fakeDb({ prefs: [{ category: 'reports', channel: 'push', enabled: true }] });
    const s = service(second.db, [new InAppChannelAdapter(), push], {
      enqueue: vi.fn(() => Promise.resolve({ id: 'j', name: 'n', queue: 'system' as const })),
    } as Partial<QueueProducer>);
    await s.notify(USER, INPUT);
    push.fail = true;
    const d = second.deliveries.find((x) => x.channel === 'push')!;
    expect(await s.deliver(d.id as string)).toBe('failed');
    expect(d).toMatchObject({ status: 'failed', reason: 'adapter_error' });
  });

  it('a queued delivery whose channel became unavailable is skipped', async () => {
    const { db, deliveries } = fakeDb({
      prefs: [{ category: 'reports', channel: 'push', enabled: true }],
    });
    const enqueue = vi.fn(() => Promise.resolve({ id: 'j', name: 'n', queue: 'system' as const }));
    await service(db, [new InAppChannelAdapter(), new FakeAvailableAdapter('push')], {
      enqueue,
    } as Partial<QueueProducer>).notify(USER, INPUT);
    const d = deliveries.find((x) => x.channel === 'push')!;
    expect(await service(db).deliver(d.id as string)).toBe('skipped');
    expect(d).toMatchObject({ status: 'skipped', reason: 'channel_unavailable' });
  });

  it('a temporary failure stays queued and retries; the last attempt records failed (P8-05)', async () => {
    const { db, deliveries } = fakeDb({
      prefs: [{ category: 'reports', channel: 'push', enabled: true }],
    });
    const enqueue = vi.fn(() => Promise.resolve({ id: 'j', name: 'n', queue: 'system' as const }));
    const flaky: NotificationChannelAdapter = {
      channel: 'push',
      available: true,
      send: () => Promise.reject(new RetryableChannelError('push_retry')),
    };
    const s = service(db, [new InAppChannelAdapter(), flaky], {
      enqueue,
    } as Partial<QueueProducer>);
    await s.notify(USER, INPUT);
    const d = deliveries.find((x) => x.channel === 'push')!;
    await expect(
      s.deliver(d.id as string, new Date(), { attempt: 1, maxAttempts: 3 }),
    ).rejects.toBeInstanceOf(RetryableChannelError);
    expect(d).toMatchObject({ status: 'queued', reason: 'push_retry' });
    expect(await s.deliver(d.id as string, new Date(), { attempt: 3, maxAttempts: 3 })).toBe(
      'failed',
    );
    expect(d).toMatchObject({ status: 'failed', reason: 'push_retry' });
  });

  it('an adapter can report skipped with a reason (push without devices, P8-05)', async () => {
    const { db, deliveries } = fakeDb({
      prefs: [{ category: 'reports', channel: 'push', enabled: true }],
    });
    const enqueue = vi.fn(() => Promise.resolve({ id: 'j', name: 'n', queue: 'system' as const }));
    const none: NotificationChannelAdapter = {
      channel: 'push',
      available: true,
      send: () => Promise.resolve({ status: 'skipped', reason: 'no_subscription' }),
    };
    const s = service(db, [new InAppChannelAdapter(), none], {
      enqueue,
    } as Partial<QueueProducer>);
    await s.notify(USER, INPUT);
    const d = deliveries.find((x) => x.channel === 'push')!;
    expect(await s.deliver(d.id as string)).toBe('skipped');
    expect(d).toMatchObject({ status: 'skipped', reason: 'no_subscription' });
  });

  it('refuses invalid producer input before touching the database', async () => {
    const { db } = fakeDb();
    await expect(
      service(db).notify(USER, { ...INPUT, link: 'https://evil.example' }),
    ).rejects.toThrow();
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });
});

describe('response schemas mirror shared-types', () => {
  it('a notification and the preferences parse with the documented schemas', () => {
    const n = toNotification({
      id: '0192f3a0-0000-7000-8000-000000000001',
      userId: USER,
      category: 'reports',
      type: 'review.weekly_ready',
      titleKey: 'reviewWeeklyReady.title',
      bodyKey: null,
      params: { count: 2 },
      link: '/reviews',
      dedupeKey: null,
      createdAt: new Date('2026-12-04T10:00:00Z'),
      readAt: null,
      dismissedAt: null,
      expiresAt: new Date('2027-03-04T10:00:00Z'),
    });
    expect(notificationSchema.parse(n)).toEqual(n);
    const prefs = {
      channels: NOTIFICATION_CHANNELS.map((channel) => ({
        channel,
        available: channel === 'in_app',
      })),
      categories: resolvePreferences([]),
      quietHours: toQuietHours(null),
      reminders: toReminderSettings(null),
      timeZone: 'Asia/Tehran',
      emailVerified: true,
    };
    expect(notificationPreferencesSchema.parse(prefs)).toEqual(prefs);
  });
});

describe('reminder settings (P8-07, ADR-0073)', () => {
  it('defaults to 09:00 with the inactivity nudge off after 3 days, and reads stored rows', () => {
    expect(toReminderSettings(null)).toEqual({
      time: '09:00',
      inactivity: false,
      inactivityDays: 3,
    });
    expect(
      toReminderSettings({ reminderMinute: 465, inactivityEnabled: true, inactivityDays: 7 }),
    ).toEqual({ time: '07:45', inactivity: true, inactivityDays: 7 });
  });
});
