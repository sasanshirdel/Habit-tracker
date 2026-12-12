/**
 * Locale routing of the admin console (P10-06, as the web app's ADR-0004): every page under
 * `/en/…` or `/fa/…`; an unprefixed path is redirected to the negotiated locale (cookie →
 * `Accept-Language` → default). No alternate links: the console is never indexed.
 */
import { defaultLocale, locales } from '@habit/localization';
import { defineRouting } from 'next-intl/routing';

export const routing = defineRouting({
  locales,
  defaultLocale,
  localePrefix: 'always',
  localeDetection: true,
  localeCookie: {
    // Its own name: the admin origin never shares a cookie with the customer app.
    name: 'ADMIN_LOCALE',
    sameSite: 'strict',
    maxAge: 60 * 60 * 24 * 365,
    secure: process.env.NODE_ENV === 'production',
  },
  alternateLinks: false,
});
