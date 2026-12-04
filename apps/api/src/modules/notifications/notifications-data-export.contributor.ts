import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { NotificationService } from './notification.service.js';
import { PushSubscriptionService } from './push-subscription.service.js';

/**
 * The notifications section (`notifications`) of the user's data export (P8-04, ADR-0025,
 * ADR-0070): quiet hours (`null` if never set), the stored category × channel choices, every
 * notification still kept (also read, dismissed and hidden ones), every delivery record and
 * (P8-05) the push devices — client, push-service host and dates only, never endpoint or keys.
 * Account deletion needs nothing here: all four tables cascade from `users`.
 */
@Injectable()
export class NotificationsDataExportContributor implements UserDataContributor, OnModuleInit {
  readonly section = 'notifications';
  readonly tables = {
    notifications: 'included',
    notification_preferences: 'included',
    notification_settings: 'included',
    notification_deliveries: 'included',
    // P8-05 (ADR-0071): metadata only — the endpoint and keys are left out (sensitive).
    push_subscriptions: 'included',
  } as const;

  constructor(
    private readonly registry: UserDataExportRegistry,
    private readonly notifications: NotificationService,
    private readonly push: PushSubscriptionService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    const [rows, pushSubscriptions] = await Promise.all([
      this.notifications.exportRows(db, userId),
      this.push.exportRows(db, userId),
    ]);
    return { ...rows, pushSubscriptions };
  }
}
