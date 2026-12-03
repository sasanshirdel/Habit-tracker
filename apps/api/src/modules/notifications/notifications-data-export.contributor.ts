import { Injectable, type OnModuleInit } from '@nestjs/common';
import { UserDataExportRegistry, type UserDataContributor } from '../../data-export/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import { NotificationService } from './notification.service.js';

/**
 * The notifications section (`notifications`) of the user's data export (P8-04, ADR-0025,
 * ADR-0070): quiet hours (`null` if never set), the stored category × channel choices, every
 * notification still kept (also read, dismissed and hidden ones) and every delivery record.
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
  } as const;

  constructor(
    private readonly registry: UserDataExportRegistry,
    private readonly notifications: NotificationService,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  collect(db: DatabaseTransaction, userId: string): Promise<unknown> {
    return this.notifications.exportRows(db, userId);
  }
}
