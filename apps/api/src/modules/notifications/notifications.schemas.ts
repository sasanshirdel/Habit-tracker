import { z } from 'zod';
import {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_CHANNELS,
  NOTIFICATION_LIMITS,
} from '@habit/shared-types';
import {
  notificationChannelTogglesSchema,
  notificationListQuerySchema,
  notificationPreferencesSaveSchema,
  notificationQuietHoursSchema,
  notificationReminderSettingsSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith, pageInfoSchema } from '../../openapi/index.js';

/**
 * Schemas of the notification routes (backlog P8-04, ADR-0070). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `notifications.test.ts`).
 */

const instant = (description: string) => z.iso.datetime().meta({ description });

export const notificationIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your notifications.' });
export const notificationListParamsSchema = notificationListQuerySchema;

export const notificationPreferencesBodySchema = notificationPreferencesSaveSchema.meta({
  description:
    'Any subset of categories (each with `in_app`, `push` and `email`) and/or `quietHours` and/or `reminders` (P8-07); what is left out keeps its value. Push and email can be stored before they are available.',
});

export const notificationSchema = component(
  z.strictObject({
    id: z.uuid(),
    category: z.enum(NOTIFICATION_CATEGORIES),
    type: z.string().meta({ description: 'Producer-defined type, e.g. `review.weekly_ready`.' }),
    titleKey: z
      .string()
      .meta({ description: 'Message key under the app’s `notifications.templates`.' }),
    bodyKey: z.string().nullable(),
    params: z
      .record(z.string(), z.union([z.string(), z.number()]))
      .meta({ description: 'Message parameters (strings and numbers only).' }),
    link: z
      .string()
      .nullable()
      .meta({ description: 'In-app path without the locale, e.g. `/reviews`.' }),
    createdAt: instant('Created (UTC).'),
    readAt: instant('When you read it (UTC); null while unread.').nullable(),
  }),
  {
    id: 'Notification',
    description:
      'One of your notifications. Holds message keys, not text: it is shown in the language you read it in.',
  },
);

export const notificationListSchema = component(
  z.strictObject({
    data: z.array(notificationSchema),
    page: pageInfoSchema,
    unreadCount: z.int().min(0).meta({ description: 'How many visible notifications are unread.' }),
  }),
  { id: 'NotificationList', description: 'Your notifications, newest first.' },
);

export const notificationUnreadCountSchema = component(z.strictObject({ count: z.int().min(0) }), {
  id: 'NotificationUnreadCount',
  description: 'How many visible notifications are unread.',
});

export const notificationReadAllSchema = component(z.strictObject({ updated: z.int().min(0) }), {
  id: 'NotificationReadAll',
  description: 'How many notifications were marked read.',
});

export const notificationPreferencesSchema = component(
  z.strictObject({
    channels: z.array(
      z.strictObject({
        channel: z.enum(NOTIFICATION_CHANNELS),
        available: z
          .boolean()
          .meta({ description: 'False until the server can deliver on this channel.' }),
      }),
    ),
    categories: z.strictObject(
      Object.fromEntries(
        NOTIFICATION_CATEGORIES.map((c) => [c, notificationChannelTogglesSchema]),
      ) as Record<
        (typeof NOTIFICATION_CATEGORIES)[number],
        typeof notificationChannelTogglesSchema
      >,
    ),
    quietHours: notificationQuietHoursSchema,
    reminders: notificationReminderSettingsSchema.meta({
      description:
        'Reminder defaults (P8-07): `time` (local `HH:MM`) of goal-deadline reminders and the inactivity nudge; the nudge is opt-in (`inactivity`) after `inactivityDays` days without a check-in, at most one a week.',
    }),
    timeZone: z
      .string()
      .meta({ description: 'Your profile time zone; quiet hours are read in it.' }),
    emailVerified: z.boolean().meta({
      description:
        'Whether your email address is verified: notification emails are sent to verified addresses only (P8-06).',
    }),
  }),
  {
    id: 'NotificationPreferences',
    description: `Per category and channel whether you get notifications, and your quiet hours (push and email wait until they end; in-app is never held back). Notifications expire after ${NOTIFICATION_LIMITS.defaultTtlDays} days.`,
  },
);

export const notificationNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'NotificationNotFoundError',
    description:
      '404 `NOT_FOUND`: not one of your notifications — missing and someone else’s look the same.',
  },
);
