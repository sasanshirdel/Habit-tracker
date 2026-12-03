import { Injectable, Logger } from '@nestjs/common';
import { PUSH_LIMITS } from '@habit/shared-types';
import { PrismaService } from '../../database/index.js';
import { WebPushSender, type PushSendOutcome } from '../../push/index.js';
import {
  RetryableChannelError,
  type ChannelSendResult,
  type NotificationChannelAdapter,
  type NotificationMessage,
} from './notification-channels.js';
import { renderPushPayload } from './push-payload.js';
import { endedSession } from './push-subscription.service.js';

/**
 * Web Push channel (backlog P8-05, ADR-0071), run by the `notifications.deliver` job. Available
 * when VAPID keys are configured. Sends the notification, rendered in the user's language, to
 * each of the user's enabled subscriptions whose session is still active:
 *
 * - any device accepted it → `delivered` (devices that failed are not retried, so a device that
 *   already got it is never sent a duplicate);
 * - 404 / 410 (or an endpoint no longer on the allow-list) → that subscription is deleted;
 * - 429 / 5xx / network on every device that did not accept → {@link RetryableChannelError}, so the
 *   job retries with backoff (and records `failed` after its last attempt);
 * - 413 → logged and `failed` (`payload_too_large`); other refusals → `failed` (`push_rejected`);
 * - no device → `skipped` (`no_subscription`).
 *
 * Each failure counts against the subscription; after `PUSH_LIMITS.maxFailures` in a row it is
 * disabled until the browser subscribes again. Logs counts and outcomes only.
 */
@Injectable()
export class PushChannelAdapter implements NotificationChannelAdapter {
  readonly channel = 'push' as const;
  private readonly logger = new Logger('PushChannel');

  constructor(
    private readonly prisma: PrismaService,
    private readonly sender: WebPushSender,
  ) {}

  get available(): boolean {
    return this.sender.available;
  }

  async send(message: NotificationMessage, now = new Date()): Promise<ChannelSendResult> {
    // Devices of sessions that ended (signed out, revoked, expired) are dropped, never sent to.
    await this.prisma.pushSubscription.deleteMany({
      where: { userId: message.userId, session: endedSession(now) },
    });
    const [subs, pref] = await Promise.all([
      this.prisma.pushSubscription.findMany({
        where: { userId: message.userId, disabledAt: null },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.userPreference.findUnique({
        where: { userId: message.userId },
        select: { locale: true },
      }),
    ]);
    if (subs.length === 0) return { status: 'skipped', reason: 'no_subscription' };
    const payload = Buffer.from(
      JSON.stringify(renderPushPayload(message, pref?.locale === 'fa' ? 'fa' : 'en')),
    );
    const topic = message.id.replace(/-/g, '');
    const outcomes: PushSendOutcome[] = [];
    for (const sub of subs) {
      const { outcome } = await this.sender.send(
        sub,
        payload,
        { ttlSeconds: PUSH_LIMITS.ttlSeconds, urgency: 'normal', topic },
        now,
      );
      outcomes.push(outcome);
      if (outcome === 'delivered') {
        await this.prisma.pushSubscription.updateMany({
          where: { id: sub.id },
          data: { lastSuccessAt: now, failureCount: 0 },
        });
      } else if (outcome === 'gone' || outcome === 'blocked') {
        await this.prisma.pushSubscription.deleteMany({ where: { id: sub.id } });
      } else {
        const failures = sub.failureCount + 1;
        await this.prisma.pushSubscription.updateMany({
          where: { id: sub.id },
          data: {
            failureCount: failures,
            ...(failures >= PUSH_LIMITS.maxFailures ? { disabledAt: now } : {}),
          },
        });
      }
    }
    const count = (o: PushSendOutcome) => outcomes.filter((x) => x === o).length;
    this.logger.log({
      msg: 'push sent',
      devices: subs.length,
      delivered: count('delivered'),
      gone: count('gone') + count('blocked'),
      retry: count('retry'),
      failed: count('rejected') + count('too_large'),
    });
    if (count('delivered') > 0) return { status: 'delivered' };
    if (count('retry') > 0) throw new RetryableChannelError('push_retry');
    if (count('too_large') > 0) return { status: 'failed', reason: 'payload_too_large' };
    if (count('rejected') > 0) return { status: 'failed', reason: 'push_rejected' };
    return { status: 'skipped', reason: 'subscription_gone' };
  }
}
