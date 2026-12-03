import { Injectable } from '@nestjs/common';
import type { NotificationChannel } from '@habit/shared-types';

/**
 * Channel adapters (backlog P8-04, ADR-0070). `NotificationService` records one delivery per
 * enabled channel; an `available` adapter other than in-app gets a `notifications.deliver` job
 * (deferred past quiet hours) that calls `send`. In-app is always available; Web Push (P8-05,
 * ADR-0071, `push-channel.adapter.ts`) when VAPID keys are configured; email is a disabled stub
 * until #74.
 */
export interface NotificationMessage {
  id: string;
  userId: string;
  category: string;
  type: string;
  titleKey: string;
  bodyKey: string | null;
  params: Record<string, string | number>;
  link: string | null;
}

/**
 * What a send achieved. `void` (or `delivered`) marks the delivery delivered; `skipped` /
 * `failed` record the reason (e.g. push with no subscribed device → `skipped`
 * `no_subscription`). Throw {@link RetryableChannelError} for a temporary failure: the
 * `notifications.deliver` job retries with backoff and records `failed` after its last attempt.
 */
export type ChannelSendResult =
  | { status: 'delivered' }
  | { status: 'skipped' | 'failed'; reason: string };

export interface NotificationChannelAdapter {
  readonly channel: NotificationChannel;
  /** False until the channel can really deliver (server configured, feature shipped). */
  readonly available: boolean;
  send(message: NotificationMessage): Promise<ChannelSendResult | void>;
}

/** A temporary failure (rate limit, push service down, network): retry later. */
export class RetryableChannelError extends Error {
  constructor(readonly reason: string) {
    super(`Notification channel temporarily failed: ${reason}`);
    this.name = 'RetryableChannelError';
  }
}

/** Injection token: every channel adapter, one per channel. */
export const NOTIFICATION_CHANNEL_ADAPTERS = Symbol('NOTIFICATION_CHANNEL_ADAPTERS');

/** In-app: the stored `notifications` row is the delivery; nothing else to send. */
@Injectable()
export class InAppChannelAdapter implements NotificationChannelAdapter {
  readonly channel = 'in_app' as const;
  readonly available = true;
  send(): Promise<void> {
    return Promise.resolve();
  }
}

/** Raised by a disabled stub if a job reaches it anyway (it never should: unavailable → skipped). */
export class ChannelUnavailableError extends Error {
  constructor(readonly channel: NotificationChannel) {
    super(`Notification channel ${channel} is not available`);
    this.name = 'ChannelUnavailableError';
  }
}

/** Email: a disabled stub until P8-06 (#74). */
@Injectable()
export class EmailChannelAdapter implements NotificationChannelAdapter {
  readonly channel = 'email' as const;
  readonly available = false;
  send(): Promise<void> {
    return Promise.reject(new ChannelUnavailableError('email'));
  }
}
