import { Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NotificationCategory } from '@habit/shared-types';
import type { BaseEnv, MailEnv } from '../../config/env.js';
import { PrismaService } from '../../database/index.js';
import { Mailer, PermanentMailError } from '../../mail/index.js';
import { signUnsubscribeToken } from './email-unsubscribe-token.js';
import {
  RetryableChannelError,
  type ChannelSendResult,
  type NotificationChannelAdapter,
  type NotificationMessage,
} from './notification-channels.js';
import { renderNotificationEmail } from './notification-email.js';
import { resolvePreferences } from './notification-policy.js';

const HOUR_MS = 3_600_000;

/** Per-user send limit (ADR-0072): excess emails are skipped (`rate_limited`), not batched. */
export const EMAIL_NOTIFICATION_LIMITS = { maxPerHour: 6 } as const;

/**
 * Email channel (backlog P8-06, ADR-0072), run by the `notifications.deliver` job in the worker.
 *
 * Available when `EMAIL_NOTIFICATIONS_SECRET` is set (it signs the unsubscribe links) and — in
 * the worker — the mail transport really hands mail on (`outbox` in development and tests; not
 * `log`). The API has no `Mailer`: there `available` only tells `notify()` and Settings whether
 * the channel is configured; the worker decides at delivery time.
 *
 * At send time: deleted account → `skipped` `no_user`; unverified address → `skipped`
 * `email_unverified`; the category's email preference turned off since the notification was
 * raised (e.g. via an unsubscribe link during quiet hours) → `skipped` `preference_off`; more than
 * {@link EMAIL_NOTIFICATION_LIMITS.maxPerHour} emails delivered in the last hour → `skipped`
 * `rate_limited`. Then the email is rendered in the profile language and handed to the `Mailer`:
 * a {@link PermanentMailError} → `failed` `email_rejected`; any other error is temporary →
 * {@link RetryableChannelError} `email_retry` (the job retries with backoff). Logs no address,
 * subject, token or content.
 */
@Injectable()
export class EmailChannelAdapter implements NotificationChannelAdapter {
  readonly channel = 'email' as const;
  private readonly logger = new Logger('EmailChannel');
  private readonly secret: string | undefined;
  private readonly webAppUrl: string | undefined;
  private readonly apiPublicUrl: string | undefined;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<BaseEnv & Partial<MailEnv>, true>,
    @Optional() private readonly mailer?: Mailer,
  ) {
    this.secret = config.get('EMAIL_NOTIFICATIONS_SECRET', { infer: true })?.reveal();
    this.webAppUrl = config.get('WEB_APP_URL', { infer: true });
    this.apiPublicUrl = config.get('API_PUBLIC_URL', { infer: true });
  }

  get available(): boolean {
    if (this.secret === undefined) return false;
    // API side: configured. Worker side: only a transport that hands mail on.
    return this.mailer === undefined || this.mailer.transportName !== 'log';
  }

  async send(message: NotificationMessage, now = new Date()): Promise<ChannelSendResult> {
    if (!this.mailer || this.secret === undefined || !this.webAppUrl || !this.apiPublicUrl) {
      return { status: 'skipped', reason: 'channel_unavailable' };
    }
    const category = message.category as NotificationCategory;
    const [user, prefs, recent] = await Promise.all([
      this.prisma.user.findUnique({
        where: { id: message.userId },
        select: {
          email: true,
          emailVerifiedAt: true,
          deletedAt: true,
          preference: { select: { locale: true } },
        },
      }),
      this.prisma.notificationPreference.findMany({
        where: { userId: message.userId, category },
      }),
      this.prisma.notificationDelivery.count({
        where: {
          userId: message.userId,
          channel: 'email',
          status: 'delivered',
          attemptedAt: { gt: new Date(now.getTime() - HOUR_MS) },
        },
      }),
    ]);
    if (!user || user.deletedAt !== null) return this.skip('no_user');
    if (user.emailVerifiedAt === null) return this.skip('email_unverified');
    if (!resolvePreferences(prefs)[category]?.email) return this.skip('preference_off');
    if (recent >= EMAIL_NOTIFICATION_LIMITS.maxPerHour) return this.skip('rate_limited');

    const locale = user.preference?.locale === 'fa' ? 'fa' : 'en';
    const email = renderNotificationEmail(message, {
      to: user.email,
      locale,
      webAppUrl: this.webAppUrl,
      apiPublicUrl: this.apiPublicUrl,
      unsubscribeToken: signUnsubscribeToken(
        this.secret,
        { userId: message.userId, category },
        now,
      ),
    });
    try {
      await this.mailer.send(email, now);
    } catch (error) {
      if (error instanceof PermanentMailError) {
        this.logger.warn({ msg: 'notification email rejected', category });
        return { status: 'failed', reason: 'email_rejected' };
      }
      throw new RetryableChannelError('email_retry');
    }
    this.logger.log({ msg: 'notification email sent', category, locale });
    return { status: 'delivered' };
  }

  private skip(reason: string): ChannelSendResult {
    this.logger.log({ msg: 'notification email skipped', reason });
    return { status: 'skipped', reason };
  }
}
