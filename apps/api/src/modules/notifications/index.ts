/**
 * Public surface of the notifications feature module (ADR-0006: other code imports only this file).
 *
 * P8-04 (ADR-0070): `NotificationService.notify` (the producer entry point), the in-app centre
 * under `/notifications`, preferences under `/notification-preferences`, the channel adapters
 * (in-app live; Web Push since P8-05 / ADR-0071 with subscriptions under `/push`; email since
 * P8-06 / ADR-0072 with one-click unsubscribe under `/notifications/unsubscribe`), the `notifications.deliver` job, the daily `notifications.purge` and the
 * `notifications` export section.
 */
export {
  ChannelUnavailableError,
  InAppChannelAdapter,
  NOTIFICATION_CHANNEL_ADAPTERS,
  RetryableChannelError,
  type ChannelSendResult,
  type NotificationChannelAdapter,
  type NotificationMessage,
} from './notification-channels.js';
export { EMAIL_NOTIFICATION_LIMITS, EmailChannelAdapter } from './email-channel.adapter.js';
export {
  UNSUBSCRIBE_TOKEN_TTL_DAYS,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
  type UnsubscribeClaim,
} from './email-unsubscribe-token.js';
export {
  NOTIFICATION_CATEGORY_NAMES,
  NOTIFICATION_EMAIL_STRINGS,
  NOTIFICATION_EMAIL_TEMPLATE,
  oneClickUnsubscribeUrl,
  renderNotificationEmail,
} from './notification-email.js';
export { PushChannelAdapter } from './push-channel.adapter.js';
export { PUSH_TEMPLATES, renderPushPayload, type PushLocale } from './push-payload.js';
export {
  PushSubscriptionInvalidError,
  PushSubscriptionNotFoundError,
  PushSubscriptionService,
  PushUnavailableError,
} from './push-subscription.service.js';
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
  DEFAULT_REMINDER_SETTINGS,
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
