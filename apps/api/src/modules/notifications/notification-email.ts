import type { NotificationCategory } from '@habit/shared-types';
import { renderEmail, type EmailLocale, type EmailMessage } from '../../mail/index.js';
import type { NotificationMessage } from './notification-channels.js';
import { PUSH_TEMPLATES, interpolate } from './push-payload.js';

/**
 * Notification emails (backlog P8-06, ADR-0072), rendered server-side in the worker in the
 * user's profile language from the notification's stored message keys and parameters, on the
 * shared transactional layout (ADR-0021: inline CSS only, no remote images, no tracking pixel,
 * `lang`/`dir`, every string HTML-escaped there). Titles and bodies come from the same table as
 * Web Push (`PUSH_TEMPLATES`, kept equal to the web app's `notifications.templates` by a test);
 * the email chrome and category names below are kept equal to the web app's messages by a test
 * too. An unknown key renders the generic title, never the raw key.
 *
 * Every email carries an RFC 8058 one-click `List-Unsubscribe` (+ `List-Unsubscribe-Post`) header
 * pointing at the API, and footer links to the unsubscribe confirm page and notification settings.
 */

export const NOTIFICATION_EMAIL_TEMPLATE = 'notifications.email';

export interface NotificationEmailStrings {
  open: string;
  /** `{category}`: the category's name. */
  footer: string;
  unsubscribe: string;
  manage: string;
  linkFallback: string;
}

/** Email chrome; equal to the web app's `notifications.email` messages (parity test). */
export const NOTIFICATION_EMAIL_STRINGS: Record<EmailLocale, NotificationEmailStrings> = {
  en: {
    open: 'Open in the app',
    footer:
      'You’re receiving this email because email notifications are on for “{category}” in your notification settings.',
    unsubscribe: 'Unsubscribe from these emails',
    manage: 'Manage notification settings',
    linkFallback: 'If the button doesn’t work, copy this link into your browser:',
  },
  fa: {
    open: 'باز کردن در برنامه',
    footer:
      'این ایمیل را دریافت می‌کنید چون در تنظیمات اعلان‌ها، اعلان ایمیلی برای «{category}» روشن است.',
    unsubscribe: 'لغو دریافت این ایمیل‌ها',
    manage: 'مدیریت تنظیمات اعلان‌ها',
    linkFallback: 'اگر دکمه کار نمی‌کند، این پیوند را در مرورگر خود باز کنید:',
  },
};

/** Category names; equal to the web app's `notifications.categories` (parity test). */
export const NOTIFICATION_CATEGORY_NAMES: Record<
  EmailLocale,
  Record<NotificationCategory, string>
> = {
  en: {
    habits: 'Habit reminders',
    tasks: 'Task reminders',
    goals: 'Goal reminders',
    focus: 'Focus reminders',
    milestones: 'Milestones',
    inactivity: 'Inactivity reminders',
    reports: 'Weekly and monthly reviews',
  },
  fa: {
    habits: 'یادآور عادت‌ها',
    tasks: 'یادآور کارها',
    goals: 'یادآور هدف‌ها',
    focus: 'یادآور تمرکز',
    milestones: 'نقطه‌های عطف',
    inactivity: 'یادآور بی‌فعالیتی',
    reports: 'مرورهای هفتگی و ماهانه',
  },
};

export interface NotificationEmailContext {
  to: string;
  locale: EmailLocale;
  /** Origin of the web app (`WEB_APP_URL`). */
  webAppUrl: string;
  /** Public origin of the API (`API_PUBLIC_URL`), for the one-click header. */
  apiPublicUrl: string;
  /** Signed token (see `email-unsubscribe-token.ts`); URL-safe characters only. */
  unsubscribeToken: string;
}

/** The one-click unsubscribe endpoint (RFC 8058) for `token`. */
export function oneClickUnsubscribeUrl(apiPublicUrl: string, token: string): string {
  return `${apiPublicUrl}/api/v1/notifications/unsubscribe?token=${encodeURIComponent(token)}`;
}

export function renderNotificationEmail(
  message: NotificationMessage,
  ctx: NotificationEmailContext,
): EmailMessage {
  const { locale } = ctx;
  const table = PUSH_TEMPLATES[locale];
  const strings = NOTIFICATION_EMAIL_STRINGS[locale];
  const category =
    NOTIFICATION_CATEGORY_NAMES[locale][message.category as NotificationCategory] ??
    table.fallbackTitle!;
  const title = interpolate(
    table[message.titleKey] ?? table.fallbackTitle!,
    message.params,
    locale,
  ).trim();
  const bodyTemplate = message.bodyKey === null ? undefined : table[message.bodyKey];
  const body =
    bodyTemplate === undefined ? null : interpolate(bodyTemplate, message.params, locale).trim();
  // The link was validated at creation as an in-app path (no scheme, host, `..` or query).
  const openUrl = `${ctx.webAppUrl}/${locale}${message.link ?? '/notifications'}`;
  const token = encodeURIComponent(ctx.unsubscribeToken);
  const rendered = renderEmail({
    locale,
    subject: title,
    preheader: body ?? title,
    heading: title,
    intro: body === null ? [] : [body],
    action: { label: strings.open, url: openUrl },
    outro: [],
    footer: strings.footer.replace('{category}', category),
    footerLinks: [
      {
        label: strings.unsubscribe,
        url: `${ctx.webAppUrl}/${locale}/auth/unsubscribe#token=${token}`,
      },
      { label: strings.manage, url: `${ctx.webAppUrl}/${locale}/settings/notifications` },
    ],
    linkFallback: strings.linkFallback,
  });
  return {
    to: ctx.to,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
    locale,
    template: NOTIFICATION_EMAIL_TEMPLATE,
    headers: {
      'List-Unsubscribe': `<${oneClickUnsubscribeUrl(ctx.apiPublicUrl, ctx.unsubscribeToken)}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    },
  };
}
