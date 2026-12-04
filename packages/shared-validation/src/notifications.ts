import { z } from 'zod';
import { paginationQuerySchema } from './pagination.js';

/**
 * Input rules of notifications (backlog P8-04, ADR-0070), shared by the API and the web settings
 * page. The lists and limits repeat `@habit/shared-types` (`NOTIFICATION_CATEGORIES`,
 * `NOTIFICATION_CHANNELS`, `NOTIFICATION_LIMITS`); a test in the API keeps them equal.
 */
export const NOTIFICATION_VALIDATION_LIMITS = {
  listDefault: 20,
  listMax: 50,
  paramsMax: 10,
  paramStringMax: 200,
  keyMaxLength: 100,
  linkMaxLength: 200,
  dedupeKeyMaxLength: 200,
} as const;

const L = NOTIFICATION_VALIDATION_LIMITS;

export const NOTIFICATION_CATEGORY_VALUES = [
  'habits',
  'tasks',
  'goals',
  'focus',
  'milestones',
  'inactivity',
  'reports',
] as const;
export const NOTIFICATION_CHANNEL_VALUES = ['in_app', 'push', 'email'] as const;

export const notificationCategorySchema = z.enum(NOTIFICATION_CATEGORY_VALUES);
export const notificationChannelSchema = z.enum(NOTIFICATION_CHANNEL_VALUES);

/** Local wall-clock time `HH:MM` (24 h). */
export const quietHoursTimeSchema = z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: 'Must be HH:MM' });

/** Quiet hours: a window in the profile time zone; start and end differ (it may cross midnight). */
export const notificationQuietHoursSchema = z
  .strictObject({
    enabled: z.boolean(),
    start: quietHoursTimeSchema,
    end: quietHoursTimeSchema,
  })
  .refine((q) => q.start !== q.end, {
    path: ['end'],
    message: 'Quiet hours must not start and end at the same time',
  });

export const notificationChannelTogglesSchema = z.strictObject({
  in_app: z.boolean(),
  push: z.boolean(),
  email: z.boolean(),
});

/** Bounds of the reminder defaults (P8-07, ADR-0073). */
export const NOTIFICATION_REMINDER_LIMITS = {
  inactivityDaysMin: 2,
  inactivityDaysMax: 14,
  inactivityDaysDefault: 3,
  defaultTime: '09:00',
} as const;

/** Reminder defaults: the time of date-only reminders and the opt-in inactivity nudge. */
export const notificationReminderSettingsSchema = z.strictObject({
  time: quietHoursTimeSchema,
  inactivity: z.boolean(),
  inactivityDays: z
    .number()
    .int()
    .min(NOTIFICATION_REMINDER_LIMITS.inactivityDaysMin)
    .max(NOTIFICATION_REMINDER_LIMITS.inactivityDaysMax),
});

/**
 * `PUT /notification-preferences`: any subset of categories (each with all three channels) and/or
 * the quiet hours; what is left out keeps its value.
 */
export const notificationPreferencesSaveSchema = z
  .strictObject({
    categories: z
      .partialRecord(notificationCategorySchema, notificationChannelTogglesSchema)
      .optional(),
    quietHours: notificationQuietHoursSchema.optional(),
    reminders: notificationReminderSettingsSchema.optional(),
  })
  .refine(
    (b) => b.categories !== undefined || b.quietHours !== undefined || b.reminders !== undefined,
    { message: 'Send categories, quietHours, reminders or any of them' },
  );
export type NotificationPreferencesSaveInput = z.input<typeof notificationPreferencesSaveSchema>;
export type NotificationPreferencesSaveRequest = z.output<typeof notificationPreferencesSaveSchema>;

/** `GET /notifications?unread&limit&cursor`: newest first; `unread=true` lists unread only. */
export const notificationListQuerySchema = z.strictObject({
  ...paginationQuerySchema.shape,
  limit: z.coerce.number().int().min(1).max(L.listMax).default(L.listDefault),
  unread: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});
export type NotificationListQuery = z.output<typeof notificationListQuerySchema>;

/** A message key under the web app's `notifications.templates` (dot-separated identifiers). */
export const notificationMessageKeySchema = z
  .string()
  .max(L.keyMaxLength)
  .regex(/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/, { message: 'Must be a message key' });

/**
 * An in-app path without the locale (`/reviews`, `/habits/<id>`): starts with one `/`, only
 * path characters, no scheme, host, `//`, `..`, query or fragment — never an open redirect.
 */
export const notificationLinkSchema = z
  .string()
  .max(L.linkMaxLength)
  .regex(/^\/(?!\/)[A-Za-z0-9_\-/]*$/, { message: 'Must be an in-app path' })
  .refine((v) => !v.split('/').includes('..'), { message: 'Must be an in-app path' });

export const notificationParamsSchema = z
  .record(
    z.string().regex(/^[a-z][A-Za-z0-9]{0,31}$/),
    z.union([z.string().max(L.paramStringMax), z.number().finite()]),
  )
  .refine((p) => Object.keys(p).length <= L.paramsMax, {
    message: `At most ${L.paramsMax} parameters`,
  });

/** What a producer hands `NotificationService.notify` (server-side only; never from a client). */
export const notificationInputSchema = z.strictObject({
  category: notificationCategorySchema,
  type: z
    .string()
    .max(L.keyMaxLength)
    .regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/),
  titleKey: notificationMessageKeySchema,
  bodyKey: notificationMessageKeySchema.nullable().default(null),
  params: notificationParamsSchema.default({}),
  link: notificationLinkSchema.nullable().default(null),
  dedupeKey: z.string().min(1).max(L.dedupeKeyMaxLength).nullable().default(null),
});
export type NotificationInput = z.input<typeof notificationInputSchema>;
export type NotificationInputParsed = z.output<typeof notificationInputSchema>;
