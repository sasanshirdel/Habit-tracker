import { Inject, Injectable } from '@nestjs/common';
import {
  PUSH_LIMITS,
  type ClientDescription,
  type PushDevice,
  type PushDeviceList,
  type PushPublicKey,
} from '@habit/shared-types';
import type { PushSubscriptionSaveRequest } from '@habit/shared-validation';
import { PrismaService, type DatabaseTransaction } from '../../database/index.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  PUSH_CONFIG,
  allowedPushEndpoint,
  fromBase64Url,
  isP256PublicKey,
  pushServiceHost,
  type PushConfig,
} from '../../push/index.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class PushUnavailableError extends Error {
  constructor() {
    super('Web Push is not available on this server');
    this.name = 'PushUnavailableError';
  }
}

/** The endpoint is not on a known push service, or the keys are not a valid P-256 key. */
export class PushSubscriptionInvalidError extends Error {
  constructor(readonly field: 'endpoint' | 'keys.p256dh') {
    super(`Invalid push subscription (${field})`);
    this.name = 'PushSubscriptionInvalidError';
  }
}

export class PushSubscriptionNotFoundError extends Error {
  constructor() {
    super('Push subscription not found');
    this.name = 'PushSubscriptionNotFoundError';
  }
}

type SubscriptionRow = Prisma.PushSubscriptionGetPayload<object>;

const clientOf = (row: SubscriptionRow): ClientDescription => ({
  browser: row.clientBrowser,
  os: row.clientOs,
  device: row.clientDevice,
});

function toDevice(row: SubscriptionRow, sessionId: string | null): PushDevice {
  return {
    id: row.id,
    client: clientOf(row),
    pushService: pushServiceHost(row.endpoint),
    current: sessionId !== null && row.sessionId === sessionId,
    createdAt: row.createdAt.toISOString(),
    lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
    disabled: row.disabledAt !== null,
  };
}

/** Subscriptions whose session has ended (signed out, revoked, expired) never receive push. */
export const endedSession = (now: Date): Prisma.UserSessionWhereInput => ({
  OR: [{ revokedAt: { not: null } }, { expiresAt: { lte: now } }],
});

/**
 * Web Push subscriptions (backlog P8-05, ADR-0071): one row per browser subscription, owned by
 * the user and bound to the session that created it. Every query is owner-scoped; another user's
 * subscription answers exactly like a missing one. The endpoint and keys are never returned,
 * logged or exported.
 */
@Injectable()
export class PushSubscriptionService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(PUSH_CONFIG) private readonly config: PushConfig,
  ) {}

  publicKey(): PushPublicKey {
    return { available: this.config.available, publicKey: this.config.publicKey };
  }

  /** Drops the user's subscriptions whose session has ended. */
  async pruneEnded(userId: string, now = new Date()): Promise<void> {
    await this.prisma.pushSubscription.deleteMany({
      where: { userId, session: endedSession(now) },
    });
  }

  async list(userId: string, sessionId: string, now = new Date()): Promise<PushDeviceList> {
    await this.pruneEnded(userId, now);
    const rows = await this.prisma.pushSubscription.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return { data: rows.map((r) => toDevice(r, sessionId)) };
  }

  /**
   * Stores (or refreshes) this browser's subscription for the signed-in user and session. Upsert
   * by endpoint: the same browser subscribing again — also after another account used it —
   * moves the row to this user and session and clears its failures.
   */
  async save(
    userId: string,
    sessionId: string,
    client: ClientDescription,
    body: PushSubscriptionSaveRequest,
  ): Promise<PushDevice> {
    if (!this.config.available) throw new PushUnavailableError();
    if (!allowedPushEndpoint(body.endpoint, { extraOrigin: this.config.extraOrigin })) {
      throw new PushSubscriptionInvalidError('endpoint');
    }
    if (!isP256PublicKey(fromBase64Url(body.keys.p256dh))) {
      throw new PushSubscriptionInvalidError('keys.p256dh');
    }
    const data = {
      userId,
      sessionId,
      p256dh: body.keys.p256dh,
      auth: body.keys.auth,
      clientBrowser: client.browser,
      clientOs: client.os,
      clientDevice: client.device,
      failureCount: 0,
      disabledAt: null,
    };
    const row = await this.prisma.$transaction(async (tx) => {
      const saved = await tx.pushSubscription.upsert({
        where: { endpoint: body.endpoint },
        create: { endpoint: body.endpoint, ...data },
        update: data,
      });
      // Keep the newest PUSH_LIMITS.subscriptionsPerUser.
      const stale = await tx.pushSubscription.findMany({
        where: { userId },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: PUSH_LIMITS.subscriptionsPerUser,
        select: { id: true },
      });
      if (stale.length > 0) {
        await tx.pushSubscription.deleteMany({ where: { id: { in: stale.map((s) => s.id) } } });
      }
      return saved;
    });
    return toDevice(row, sessionId);
  }

  async remove(userId: string, id: string): Promise<void> {
    if (!UUID.test(id)) throw new PushSubscriptionNotFoundError();
    const { count } = await this.prisma.pushSubscription.deleteMany({
      where: { id: id.toLowerCase(), userId },
    });
    if (count === 0) throw new PushSubscriptionNotFoundError();
  }

  /** Idempotent: removes this user's subscription with that endpoint, if any. */
  async unsubscribe(userId: string, endpoint: string): Promise<void> {
    await this.prisma.pushSubscription.deleteMany({ where: { userId, endpoint } });
  }

  /** Export (ADR-0025, ADR-0071): metadata only — never the endpoint or the keys. */
  async exportRows(db: DatabaseTransaction, userId: string) {
    const rows = await db.pushSubscription.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
    return rows.map((r) => ({
      id: r.id,
      client: clientOf(r),
      pushService: pushServiceHost(r.endpoint),
      createdAt: r.createdAt.toISOString(),
      lastSuccessAt: r.lastSuccessAt?.toISOString() ?? null,
      failureCount: r.failureCount,
      disabledAt: r.disabledAt?.toISOString() ?? null,
    }));
  }
}
