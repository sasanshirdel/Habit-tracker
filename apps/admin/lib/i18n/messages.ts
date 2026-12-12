import type { Locale } from '@habit/localization';
import en from './messages/en.json';
import fa from './messages/fa.json';

/** English is the reference catalogue: its shape types every `t('…')` key (see `global.d.ts`). */
export type Messages = typeof en;

/** Both catalogues must have identical keys and ICU arguments (parity test in `i18n.test.ts`). */
export const messages: Record<Locale, Messages> = { en, fa };
