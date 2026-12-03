import { Injectable } from '@nestjs/common';
import type { NotificationChannel } from '@habit/shared-types';

/**
 * Channel adapters (backlog P8-04, ADR-0070). `NotificationService` records one delivery per
 * enabled channel; an `available` adapter other than in-app gets a `notifications.deliver` job
 * (deferred past quiet hours) that calls `send`. In this phase only in-app is available: Web Push
 * (#73) and email (#74) replace the disabled stubs below without touching the service.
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

export interface NotificationChannelAdapter {
  readonly channel: NotificationChannel;
  /** False until the channel can really deliver (server configured, feature shipped). */
  readonly available: boolean;
  send(message: NotificationMessage): Promise<void>;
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

/** Web Push: a disabled stub until P8-05 (#73). */
@Injectable()
export class PushChannelAdapter implements NotificationChannelAdapter {
  readonly channel = 'push' as const;
  readonly available = false;
  send(): Promise<void> {
    return Promise.reject(new ChannelUnavailableError('push'));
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

/** The adapter list as a provider (shared by the API and worker modules). */
export const channelAdaptersProvider = {
  provide: NOTIFICATION_CHANNEL_ADAPTERS,
  useFactory: (
    inApp: InAppChannelAdapter,
    push: PushChannelAdapter,
    email: EmailChannelAdapter,
  ): NotificationChannelAdapter[] => [inApp, push, email],
  inject: [InAppChannelAdapter, PushChannelAdapter, EmailChannelAdapter],
};
