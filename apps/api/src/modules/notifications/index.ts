/**
 * Public surface of the notifications feature module (ADR-0006: other code imports only this file).
 *
 * P8-04 (ADR-0070): `NotificationService.notify` (the producer entry point), the in-app centre
 * under `/notifications`, preferences under `/notification-preferences`, the channel adapters
 * (in-app live; push and email disabled stubs for #73 / #74), the `notifications.deliver` job, the
 * daily `notifications.purge` and the `notifications` export section.
 */
export {
  ChannelUnavailableError,
  EmailChannelAdapter,
  InAppChannelAdapter,
  NOTIFICATION_CHANNEL_ADAPTERS,
  PushChannelAdapter,
  type NotificationChannelAdapter,
  type NotificationMessage,
} from './notification-channels.js';
export {
  NOTIFICATION_PURGE_POLICY,
  NotificationDeliverHandler,
  NotificationPurgeHandler,
  NotificationPurgeService,
} from './notification-handlers.js';
export {
  NOTIFICATION_DELIVER_JOB,
  NOTIFICATION_SCHEDULES,
  NOTIFICATIONS_PURGE_JOB,
  NOTIFICATIONS_PURGE_SCHEDULE,
} from './notification-jobs.js';
export {
  DEFAULT_CHANNELS,
  DEFAULT_QUIET_HOURS,
  quietHoursEnd,
  resolvePreferences,
} from './notification-policy.js';
export {
  NotificationNotFoundError,
  NotificationService,
  toNotification,
  type NotifyOptions,
  type NotifyResult,
  type NotifyStatus,
} from './notification.service.js';
export { NotificationsDataExportContributor } from './notifications-data-export.contributor.js';
export {
  NotificationsCoreModule,
  NotificationsJobsModule,
  NotificationsModule,
} from './notifications.module.js';
