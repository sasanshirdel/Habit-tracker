import { Module } from '@nestjs/common';
import { MailModule } from '../../mail/index.js';
import { PushModule } from '../../push/index.js';
import { channelAdaptersProvider } from './notification-adapters.provider.js';
import { EmailChannelAdapter } from './email-channel.adapter.js';
import { EmailUnsubscribeController } from './email-unsubscribe.controller.js';
import { EmailUnsubscribeService } from './email-unsubscribe.service.js';
import { InAppChannelAdapter } from './notification-channels.js';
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
import { PushChannelAdapter } from './push-channel.adapter.js';
import { PushSubscriptionService } from './push-subscription.service.js';
import { PushController } from './push.controller.js';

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
@Module({ imports: [PushModule], providers: CORE, exports: [NotificationService] })
export class NotificationsCoreModule {}

/**
 * Notifications feature module (backlog P8-04, ADR-0070): `notifications`,
 * `notification_preferences`, `notification_settings`, `notification_deliveries` and (P8-05,
 * ADR-0071) `push_subscriptions`; the API under `/notifications`, `/notification-preferences`,
 * `/push` and (P8-06, ADR-0072) the public `/notifications/unsubscribe`, and the `notifications`
 * export section.
 */
@Module({
  imports: [PushModule],
  controllers: [
    NotificationsController,
    NotificationPreferencesController,
    PushController,
    EmailUnsubscribeController,
  ],
  providers: [
    ...CORE,
    PushSubscriptionService,
    EmailUnsubscribeService,
    NotificationsDataExportContributor,
  ],
  exports: [NotificationService],
})
export class NotificationsModule {}

/**
 * Worker-side part: the delivery job and the daily purge (registered by `WorkerModule`). Only here
 * does the email adapter get a `Mailer` (P8-06, ADR-0072): the worker sends every email.
 */
@Module({
  imports: [PushModule, MailModule],
  providers: [
    ...CORE,
    NotificationPurgeService,
    NotificationPurgeHandler,
    NotificationDeliverHandler,
  ],
  exports: [NotificationPurgeHandler, NotificationDeliverHandler, NotificationService],
})
export class NotificationsJobsModule {}
