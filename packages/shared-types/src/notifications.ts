/**
 * Notifications (backlog P8-04, ADR-0070): the in-app notification centre and the per-category,
 * per-channel preferences. A notification stores message **keys** and parameters, never rendered
 * text, so the user's current language is applied when it is read. In-app, Web Push (#73) and
 * email (#74) deliver through the same channel adapters.
 */

export const NOTIFICATION_CATEGORIES = [
  'habits',
  'tasks',
  'goals',
  'focus',
  'milestones',
  'inactivity',
  'reports',
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export const NOTIFICATION_CHANNELS = ['in_app', 'push', 'email'] as const;
export type NotificationChannel = (typeof NOTIFICATION_CHANNELS)[number];

export const NOTIFICATION_LIMITS = {
  listDefault: 20,
  listMax: 50,
  /** Most parameters one notification carries; each a string ≤ 200 characters or a number. */
  paramsMax: 10,
  paramStringMax: 200,
  keyMaxLength: 100,
  linkMaxLength: 200,
  dedupeKeyMaxLength: 200,
  /** A notification expires this many days after it was created unless its producer says otherwise. */
  defaultTtlDays: 90,
  /** Read or dismissed notifications are deleted this many days later. */
  retainHandledDays: 30,
} as const;

/** Which channels the server can deliver right now (push and email arrive with #73 and #74). */
export interface NotificationChannelInfo {
  channel: NotificationChannel;
  available: boolean;
}

export type NotificationParams = Record<string, string | number>;

/** One in-app notification, as read by its owner. */
export interface AppNotification {
  id: string;
  category: NotificationCategory;
  /** Producer-defined type, e.g. `review.weekly_ready`. */
  type: string;
  /** Message keys under the web app's `notifications.templates` namespace. */
  titleKey: string;
  bodyKey: string | null;
  params: NotificationParams;
  /** In-app path without the locale prefix (e.g. `/reviews`), or null. */
  link: string | null;
  createdAt: string;
  readAt: string | null;
}

/** `GET /notifications`: newest first, plus the unread count. */
export interface NotificationList {
  data: AppNotification[];
  page: { nextCursor: string | null; hasMore: boolean; limit: number };
  unreadCount: number;
}

export interface NotificationUnreadCount {
  count: number;
}

export type NotificationChannelToggles = Record<NotificationChannel, boolean>;

export interface NotificationQuietHours {
  enabled: boolean;
  /** Local `HH:MM` in the profile time zone; a window may cross midnight (22:00 → 07:00). */
  start: string;
  end: string;
}

/** Reminder defaults (P8-07, ADR-0073). */
export interface NotificationReminderSettings {
  /** Local `HH:MM` (profile time zone) of date-only reminders: goal deadlines, the nudge. */
  time: string;
  /** Opt-in nudge after `inactivityDays` days without a check-in; at most one a week. */
  inactivity: boolean;
  /** 2..14. */
  inactivityDays: number;
}

/** `GET` / `PUT /notification-preferences`. */
export interface NotificationPreferences {
  channels: NotificationChannelInfo[];
  categories: Record<NotificationCategory, NotificationChannelToggles>;
  quietHours: NotificationQuietHours;
  /** Reminder defaults (P8-07, ADR-0073). */
  reminders: NotificationReminderSettings;
  /** The profile time zone quiet hours are read in (changed in Settings → Preferences). */
  timeZone: string;
  /** Whether the account's address is verified: email notifications need it (P8-06, ADR-0072). */
  emailVerified: boolean;
}

/** `GET` / `POST /notifications/unsubscribe` (P8-06, ADR-0072): what the emailed link stops. */
export interface EmailUnsubscribeResult {
  category: NotificationCategory;
  channel: 'email';
}
