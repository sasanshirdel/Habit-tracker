import { Module } from '@nestjs/common';
import {
  EmailChannelAdapter,
  InAppChannelAdapter,
  PushChannelAdapter,
  channelAdaptersProvider,
} from './notification-channels.js';
import {
  NotificationDeliverHandler,
  NotificationPurgeHandler,
  NotificationPurgeService,
} from './notification-handlers.js';
import { NotificationService } from './notification.service.js';
import {
  NotificationPreferencesController,
  NotificationsController,
} from './notifications.controller.js';
import { NotificationsDataExportContributor } from './notifications-data-export.contributor.js';

const CORE = [
  InAppChannelAdapter,
  PushChannelAdapter,
  EmailChannelAdapter,
  channelAdaptersProvider,
  NotificationService,
];

/**
 * The producer side only (P8-04, ADR-0070): `NotificationService.notify` with its channel
 * adapters, for feature modules that raise notifications (imported by reviews).
 */
@Module({ providers: CORE, exports: [NotificationService] })
export class NotificationsCoreModule {}

/**
 * Notifications feature module (backlog P8-04, ADR-0070): `notifications`,
 * `notification_preferences`, `notification_settings` and `notification_deliveries`, the API under
 * `/notifications` and `/notification-preferences`, and the `notifications` export section.
 */
@Module({
  controllers: [NotificationsController, NotificationPreferencesController],
  providers: [...CORE, NotificationsDataExportContributor],
  exports: [NotificationService],
})
export class NotificationsModule {}

/** Worker-side part: the delivery job and the daily purge (registered by `WorkerModule`). */
@Module({
  providers: [
    ...CORE,
    NotificationPurgeService,
    NotificationPurgeHandler,
    NotificationDeliverHandler,
  ],
  exports: [NotificationPurgeHandler, NotificationDeliverHandler, NotificationService],
})
export class NotificationsJobsModule {}
