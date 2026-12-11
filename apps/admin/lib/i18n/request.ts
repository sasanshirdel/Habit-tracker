/** Per-request next-intl configuration (wired in through the plugin in `next.config.ts`). */
import { hasLocale } from 'next-intl';
import { getRequestConfig } from 'next-intl/server';
import { messages } from './messages';
import { routing } from './routing';

export default getRequestConfig(async ({ requestLocale }) => {
  const requested = await requestLocale;
  const locale = hasLocale(routing.locales, requested) ? requested : routing.defaultLocale;
  // Admin times are shown in UTC with the zone named (audit records are UTC instants).
  return { locale, messages: messages[locale], timeZone: 'UTC' };
});
