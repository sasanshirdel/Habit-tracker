import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NotificationCategory } from '@habit/shared-types';
import type { BaseEnv } from '../../config/env.js';
import { PrismaService } from '../../database/index.js';
import { verifyUnsubscribeToken, type UnsubscribeClaim } from './email-unsubscribe-token.js';

/** The link is malformed, tampered, expired, signed with an old secret or for a gone account. */
export class UnsubscribeTokenInvalidError extends Error {
  constructor() {
    super('Unsubscribe link is invalid');
    this.name = 'UnsubscribeTokenInvalidError';
  }
}

/**
 * One-click unsubscribe from notification emails (backlog P8-06, ADR-0072). The signed token is
 * the only credential (no session): it names one user and one category and can only turn that
 * category's **email** channel off — never read data, never change anything else. Idempotent.
 */
@Injectable()
export class EmailUnsubscribeService {
  private readonly logger = new Logger('EmailUnsubscribe');
  private readonly secret: string | undefined;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<BaseEnv, true>,
  ) {
    this.secret = config.get('EMAIL_NOTIFICATIONS_SECRET', { infer: true })?.reveal();
  }

  /** What the link would do (for the confirm page); throws when it would do nothing. */
  async check(token: unknown, now = new Date()): Promise<{ category: NotificationCategory }> {
    const claim = await this.claim(token, now);
    return { category: claim.category };
  }

  async unsubscribe(token: unknown, now = new Date()): Promise<{ category: NotificationCategory }> {
    const { userId, category } = await this.claim(token, now);
    await this.prisma.notificationPreference.upsert({
      where: { userId_category_channel: { userId, category, channel: 'email' } },
      create: { userId, category, channel: 'email', enabled: false },
      update: { enabled: false },
    });
    // Category only: never the user, address or token.
    this.logger.log({ msg: 'email notifications unsubscribed', category });
    return { category };
  }

  private async claim(token: unknown, now: Date): Promise<UnsubscribeClaim> {
    const claim =
      this.secret === undefined ? null : verifyUnsubscribeToken(this.secret, token, now);
    if (!claim) throw new UnsubscribeTokenInvalidError();
    const user = await this.prisma.user.findUnique({
      where: { id: claim.userId },
      select: { deletedAt: true },
    });
    if (!user || user.deletedAt !== null) throw new UnsubscribeTokenInvalidError();
    return claim;
  }
}
