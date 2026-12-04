import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  NOTIFICATION_CHANNELS,
  NOTIFICATION_LIMITS,
  type AppNotification,
  type NotificationCategory,
  type NotificationChannel,
  type NotificationList,
  type NotificationPreferences,
} from '@habit/shared-types';
import {
  notificationInputSchema,
  type NotificationInput,
  type NotificationListQuery,
  type NotificationPreferencesSaveRequest,
} from '@habit/shared-validation';
import { z } from 'zod';
import { decodeCursor, paginate } from '../../common/pagination/pagination.js';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { QueueProducer } from '../../queue/queue-producer.service.js';
import {
  NOTIFICATION_CHANNEL_ADAPTERS,
  RetryableChannelError,
  type ChannelSendResult,
  type NotificationChannelAdapter,
  type NotificationMessage,
} from './notification-channels.js';
import { NOTIFICATION_DELIVER_JOB } from './notification-jobs.js';
import {
  quietHoursEnd,
  resolvePreferences,
  toMinute,
  toQuietHours,
  toReminderSettings,
} from './notification-policy.js';

const DAY_MS = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The keyset cursor of the list: the last notification's creation instant and id. */
const cursorSchema = z.strictObject({ c: z.iso.datetime(), i: z.uuid() });

export class NotificationNotFoundError extends Error {
  constructor() {
    super('Notification not found');
    this.name = 'NotificationNotFoundError';
  }
}

export type NotifyStatus = 'created' | 'duplicate' | 'disabled' | 'no_user';
export interface NotifyResult {
  status: NotifyStatus;
  notificationId: string | null;
}

export interface NotifyOptions {
  now?: Date;
  /** Default `NOTIFICATION_LIMITS.defaultTtlDays` after `now`. */
  expiresAt?: Date;
}

type NotificationRow = Prisma.NotificationGetPayload<object>;

export function toNotification(row: NotificationRow): AppNotification {
  return {
    id: row.id,
    category: row.category as NotificationCategory,
    type: row.type,
    titleKey: row.titleKey,
    bodyKey: row.bodyKey,
    params: (row.params ?? {}) as Record<string, string | number>,
    link: row.link,
    createdAt: row.createdAt.toISOString(),
    readAt: row.readAt?.toISOString() ?? null,
  };
}

/** Rows the centre shows: the owner's, not dismissed, not expired. */
const visible = (userId: string, now: Date): Prisma.NotificationWhereInput => ({
  userId,
  dismissedAt: null,
  expiresAt: { gt: now },
});

/**
 * Notifications (backlog P8-04, ADR-0070). `notify` is the one entry point producers use: it
 * resolves the user's category × channel preferences, stores the notification once per dedupe key
 * (the row is the in-app channel; it is stored hidden when only other channels are on) and records
 * one delivery per enabled channel. Quiet hours (profile time zone) defer push and email only —
 * in-app is never held back. Channels whose adapter is not available yet are recorded `skipped`.
 * Everything else here is the owner-scoped centre and the preferences.
 */
@Injectable()
export class NotificationService {
  private readonly logger = new Logger('Notifications');
  private readonly adapters: ReadonlyMap<NotificationChannel, NotificationChannelAdapter>;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(NOTIFICATION_CHANNEL_ADAPTERS) adapters: NotificationChannelAdapter[],
    @Optional() private readonly queue?: QueueProducer,
  ) {
    this.adapters = new Map(adapters.map((a) => [a.channel, a]));
  }

  /** Which channels can deliver right now. */
  channelInfo() {
    return NOTIFICATION_CHANNELS.map((channel) => ({
      channel,
      available: this.adapters.get(channel)?.available ?? false,
    }));
  }

  async notify(
    userId: string,
    input: NotificationInput,
    options: NotifyOptions = {},
  ): Promise<NotifyResult> {
    const n = notificationInputSchema.parse(input);
    const now = options.now ?? new Date();
    const expiresAt =
      options.expiresAt ?? new Date(now.getTime() + NOTIFICATION_LIMITS.defaultTtlDays * DAY_MS);
    const [user, rows, settings] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { deletedAt: true, preference: { select: { timezone: true } } },
      }),
      this.prisma.notificationPreference.findMany({ where: { userId, category: n.category } }),
      this.prisma.notificationSettings.findUnique({ where: { userId } }),
    ]);
    if (!user || user.deletedAt !== null) return { status: 'no_user', notificationId: null };
    const toggles = resolvePreferences(rows)[n.category];
    const enabled = NOTIFICATION_CHANNELS.filter((c) => toggles[c]);
    if (enabled.length === 0) return { status: 'disabled', notificationId: null };

    const timeZone = user.preference?.timezone ?? 'UTC';
    const deferUntil = quietHoursEnd(now, toQuietHours(settings), timeZone);
    const queued: { id: string; delayMs: number }[] = [];

    const created = await this.prisma.$transaction(async (tx) => {
      const inserted = await tx.notification.createManyAndReturn({
        data: [
          {
            userId,
            category: n.category,
            type: n.type,
            titleKey: n.titleKey,
            bodyKey: n.bodyKey,
            params: n.params,
            link: n.link,
            dedupeKey: n.dedupeKey,
            createdAt: now,
            expiresAt,
            // In-app off for this category: kept only as the parent of the other channels.
            dismissedAt: toggles.in_app ? null : now,
          },
        ],
        skipDuplicates: true,
        select: { id: true },
      });
      const row = inserted[0];
      if (!row) return null;
      for (const channel of enabled) {
        const adapter = this.adapters.get(channel);
        if (channel === 'in_app') {
          await tx.notificationDelivery.create({
            data: {
              notificationId: row.id,
              userId,
              channel,
              status: 'delivered',
              scheduledAt: now,
              attemptedAt: now,
            },
          });
        } else if (!adapter?.available) {
          await tx.notificationDelivery.create({
            data: {
              notificationId: row.id,
              userId,
              channel,
              status: 'skipped',
              reason: 'channel_unavailable',
              scheduledAt: now,
            },
          });
        } else {
          const scheduledAt = deferUntil ?? now;
          const d = await tx.notificationDelivery.create({
            data: { notificationId: row.id, userId, channel, status: 'queued', scheduledAt },
            select: { id: true },
          });
          queued.push({ id: d.id, delayMs: scheduledAt.getTime() - now.getTime() });
        }
      }
      return row.id;
    });
    if (created === null) return { status: 'duplicate', notificationId: null };

    for (const job of queued) {
      try {
        if (!this.queue) throw new Error('no queue');
        await this.queue.enqueue(
          NOTIFICATION_DELIVER_JOB,
          { deliveryId: job.id },
          { jobId: `notification-delivery-${job.id}`, delayMs: job.delayMs },
        );
      } catch {
        await this.prisma.notificationDelivery.update({
          where: { id: job.id },
          data: { status: 'failed', reason: 'queue_unavailable', attemptedAt: new Date() },
        });
        this.logger.warn({ msg: 'notification delivery not queued', deliveryId: job.id });
      }
    }
    // Ids and categories only: never titles, parameters or links.
    this.logger.log({ msg: 'notification stored', category: n.category, channels: enabled });
    return { status: 'created', notificationId: created };
  }

  /**
   * Runs one queued delivery (the `notifications.deliver` job); idempotent. A temporary adapter
   * failure ({@link RetryableChannelError}) keeps the delivery `queued` and rethrows, so the job
   * retries with backoff — until `attempt` reaches `maxAttempts`, when it is recorded `failed`.
   */
  async deliver(
    deliveryId: string,
    now = new Date(),
    attempt: { attempt: number; maxAttempts: number } = { attempt: 1, maxAttempts: 1 },
  ): Promise<string> {
    const d = await this.prisma.notificationDelivery.findUnique({
      where: { id: deliveryId },
      include: { notification: true },
    });
    if (!d || d.status !== 'queued') return 'not_queued';
    const adapter = this.adapters.get(d.channel as NotificationChannel);
    if (!adapter?.available) {
      await this.prisma.notificationDelivery.update({
        where: { id: d.id },
        data: { status: 'skipped', reason: 'channel_unavailable', attemptedAt: now },
      });
      return 'skipped';
    }
    const message: NotificationMessage = {
      id: d.notification.id,
      userId: d.userId,
      category: d.notification.category,
      type: d.notification.type,
      titleKey: d.notification.titleKey,
      bodyKey: d.notification.bodyKey,
      params: (d.notification.params ?? {}) as Record<string, string | number>,
      link: d.notification.link,
    };
    let result: ChannelSendResult;
    try {
      result = (await adapter.send(message)) ?? { status: 'delivered' };
    } catch (error) {
      const retryable = error instanceof RetryableChannelError;
      if (retryable && attempt.attempt < attempt.maxAttempts) {
        await this.prisma.notificationDelivery.update({
          where: { id: d.id },
          data: { reason: error.reason, attemptedAt: now },
        });
        throw error;
      }
      await this.prisma.notificationDelivery.update({
        where: { id: d.id },
        data: {
          status: 'failed',
          reason: retryable ? error.reason : 'adapter_error',
          attemptedAt: now,
        },
      });
      return 'failed';
    }
    await this.prisma.notificationDelivery.update({
      where: { id: d.id },
      data: {
        status: result.status,
        reason: result.status === 'delivered' ? null : result.reason,
        attemptedAt: now,
      },
    });
    return result.status;
  }

  async list(
    userId: string,
    query: NotificationListQuery,
    now = new Date(),
  ): Promise<NotificationList> {
    const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor, cursorSchema);
    const after: Prisma.NotificationWhereInput =
      cursor === null
        ? {}
        : {
            OR: [
              { createdAt: { lt: new Date(cursor.c) } },
              { createdAt: new Date(cursor.c), id: { lt: cursor.i } },
            ],
          };
    const base = visible(userId, now);
    const [rows, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where: { AND: [base, after, query.unread ? { readAt: null } : {}] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: query.limit + 1,
      }),
      this.prisma.notification.count({ where: { ...base, readAt: null } }),
    ]);
    const page = paginate(rows, query.limit, (last) => ({
      c: last.createdAt.toISOString(),
      i: last.id,
    }));
    return { data: page.data.map(toNotification), page: page.page, unreadCount };
  }

  async unreadCount(userId: string, now = new Date()): Promise<number> {
    return this.prisma.notification.count({ where: { ...visible(userId, now), readAt: null } });
  }

  /** Marks one notification read (idempotent: the first read time is kept). */
  async markRead(userId: string, id: string, now = new Date()): Promise<AppNotification> {
    if (!UUID.test(id)) throw new NotificationNotFoundError();
    const where = { ...visible(userId, now), id: id.toLowerCase() };
    await this.prisma.notification.updateMany({
      where: { ...where, readAt: null },
      data: { readAt: now },
    });
    const row = await this.prisma.notification.findFirst({ where });
    if (!row) throw new NotificationNotFoundError();
    return toNotification(row);
  }

  async markAllRead(userId: string, now = new Date()): Promise<number> {
    const { count } = await this.prisma.notification.updateMany({
      where: { ...visible(userId, now), readAt: null },
      data: { readAt: now },
    });
    return count;
  }

  /** Hides a notification from the centre (kept until the purge, so its dedupe key still holds). */
  async dismiss(userId: string, id: string, now = new Date()): Promise<void> {
    if (!UUID.test(id)) throw new NotificationNotFoundError();
    const exists = await this.prisma.notification.findFirst({
      where: { id: id.toLowerCase(), userId },
      select: { id: true },
    });
    if (!exists) throw new NotificationNotFoundError();
    await this.prisma.notification.updateMany({
      where: { id: exists.id, userId, dismissedAt: null },
      data: { dismissedAt: now },
    });
  }

  async preferences(userId: string): Promise<NotificationPreferences> {
    const [rows, settings, pref, user] = await Promise.all([
      this.prisma.notificationPreference.findMany({ where: { userId } }),
      this.prisma.notificationSettings.findUnique({ where: { userId } }),
      this.prisma.userPreference.findUnique({ where: { userId }, select: { timezone: true } }),
      this.prisma.user.findUnique({ where: { id: userId }, select: { emailVerifiedAt: true } }),
    ]);
    return {
      channels: this.channelInfo(),
      categories: resolvePreferences(rows),
      quietHours: toQuietHours(settings),
      reminders: toReminderSettings(settings),
      timeZone: pref?.timezone ?? 'UTC',
      emailVerified: (user?.emailVerifiedAt ?? null) !== null,
    };
  }

  async savePreferences(
    userId: string,
    body: NotificationPreferencesSaveRequest,
  ): Promise<NotificationPreferences> {
    await this.prisma.$transaction(async (tx) => {
      for (const [category, toggles] of Object.entries(body.categories ?? {})) {
        if (!toggles) continue;
        for (const channel of NOTIFICATION_CHANNELS) {
          await tx.notificationPreference.upsert({
            where: { userId_category_channel: { userId, category, channel } },
            create: { userId, category, channel, enabled: toggles[channel] },
            update: { enabled: toggles[channel] },
          });
        }
      }
      if (body.quietHours) {
        const data = {
          quietHoursEnabled: body.quietHours.enabled,
          quietStartMinute: toMinute(body.quietHours.start),
          quietEndMinute: toMinute(body.quietHours.end),
        };
        await tx.notificationSettings.upsert({
          where: { userId },
          create: { userId, ...data },
          update: data,
        });
      }
      if (body.reminders) {
        // P8-07 (ADR-0073): the time of date-only reminders and the opt-in inactivity nudge.
        const data = {
          reminderMinute: toMinute(body.reminders.time),
          inactivityEnabled: body.reminders.inactivity,
          inactivityDays: body.reminders.inactivityDays,
        };
        await tx.notificationSettings.upsert({
          where: { userId },
          create: { userId, ...data },
          update: data,
        });
      }
    });
    return this.preferences(userId);
  }

  /** Everything of the user for the data export (ADR-0025, ADR-0070). */
  async exportRows(db: DatabaseTransaction, userId: string) {
    const [settings, preferences, notifications, deliveries] = await Promise.all([
      db.notificationSettings.findUnique({ where: { userId } }),
      db.notificationPreference.findMany({
        where: { userId },
        orderBy: [{ category: 'asc' }, { channel: 'asc' }],
      }),
      db.notification.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      db.notificationDelivery.findMany({
        where: { userId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
    ]);
    return {
      quietHours: settings ? toQuietHours(settings) : null,
      reminders: settings ? toReminderSettings(settings) : null,
      preferences: preferences.map((p) => ({
        category: p.category,
        channel: p.channel,
        enabled: p.enabled,
        updatedAt: p.updatedAt.toISOString(),
      })),
      notifications: notifications.map((row) => ({
        ...toNotification(row),
        dedupeKey: row.dedupeKey,
        dismissedAt: row.dismissedAt?.toISOString() ?? null,
        expiresAt: row.expiresAt.toISOString(),
      })),
      deliveries: deliveries.map((d) => ({
        id: d.id,
        notificationId: d.notificationId,
        channel: d.channel,
        status: d.status,
        reason: d.reason,
        scheduledAt: d.scheduledAt.toISOString(),
        attemptedAt: d.attemptedAt?.toISOString() ?? null,
        createdAt: d.createdAt.toISOString(),
      })),
    };
  }
}
