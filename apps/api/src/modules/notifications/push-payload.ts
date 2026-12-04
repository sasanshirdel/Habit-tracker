import { PUSH_LIMITS, type PushPayload } from '@habit/shared-types';
import type { NotificationMessage } from './notification-channels.js';

/**
 * Server-side rendering of Web Push payloads (backlog P8-05, ADR-0071). A push notification is
 * shown by the service worker without the app, so its text is rendered here, in the user's
 * profile language, from the same message keys the in-app centre resolves in the web app
 * (`notifications.templates` in `apps/web/lib/i18n/messages/{en,fa}.json`; a unit test keeps
 * these copies equal). An unknown key renders the generic title, never the raw key.
 *
 * Content rule (SECURITY.md): the payload carries the title, the body and the in-app path only —
 * the same texts the producer chose for a lock screen; no journal text, no e-mail address, no ids
 * other than the notification's own.
 */

export type PushLocale = 'en' | 'fa';

/** Message key → text, per locale. Keys are `notifications.templates.<key>` in the web app. */
export const PUSH_TEMPLATES: Record<PushLocale, Record<string, string>> = {
  en: {
    fallbackTitle: 'Notification',
    'reviewWeeklyReady.title': 'Your weekly review is ready',
    'reviewWeeklyReady.body': 'See how last week went and choose your next steps.',
    'reviewMonthlyReady.title': 'Your monthly review is ready',
    'reviewMonthlyReady.body': 'See how last month went and choose your next steps.',
  },
  fa: {
    fallbackTitle: 'اعلان',
    'reviewWeeklyReady.title': 'مرور هفتگی شما آماده است',
    'reviewWeeklyReady.body': 'ببینید هفتهٔ گذشته چطور گذشت و قدم‌های بعدی را انتخاب کنید.',
    'reviewMonthlyReady.title': 'مرور ماهانهٔ شما آماده است',
    'reviewMonthlyReady.body': 'ببینید ماه گذشته چطور گذشت و قدم‌های بعدی را انتخاب کنید.',
  },
};

const MAX_TEXT = 500;

/** `{name}` placeholders; numbers in the locale's digits. Unknown placeholders are left empty. */
export function interpolate(
  template: string,
  params: Record<string, string | number>,
  locale: PushLocale,
): string {
  const numbers = new Intl.NumberFormat(locale === 'fa' ? 'fa-IR' : 'en-US');
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined) return '';
    return typeof value === 'number' ? numbers.format(value) : value;
  });
}

const clip = (text: string, max: number) =>
  [...text].length > max ? `${[...text].slice(0, max - 1).join('')}…` : text;

export function renderPushPayload(message: NotificationMessage, locale: PushLocale): PushPayload {
  const table = PUSH_TEMPLATES[locale];
  const titleTemplate = table[message.titleKey] ?? table.fallbackTitle!;
  const bodyTemplate = message.bodyKey === null ? undefined : table[message.bodyKey];
  const payload: PushPayload = {
    v: 1,
    id: message.id,
    title: clip(interpolate(titleTemplate, message.params, locale), MAX_TEXT),
    body:
      bodyTemplate === undefined
        ? null
        : clip(interpolate(bodyTemplate, message.params, locale), MAX_TEXT),
    // The link is an in-app path validated at creation (no scheme, host, `..`, query).
    url: `/${locale}${message.link ?? '/notifications'}`,
    lang: locale,
    dir: locale === 'fa' ? 'rtl' : 'ltr',
  };
  // Never exceed the payload budget: drop the body, then shorten the title.
  if (Buffer.byteLength(JSON.stringify(payload)) > PUSH_LIMITS.payloadMaxBytes) {
    payload.body = null;
    payload.title = clip(payload.title, 120);
  }
  return payload;
}
