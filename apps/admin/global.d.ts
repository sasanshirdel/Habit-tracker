import type { Locale } from '@habit/localization';
import type { Messages } from './lib/i18n/messages';

// Typed next-intl: unknown message keys and locales are compile errors.
declare module 'next-intl' {
  interface AppConfig {
    Locale: Locale;
    Messages: Messages;
  }
}
