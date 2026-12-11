/**
 * Admin-side locale helpers: the same locales, default and direction as the web app, from
 * `@habit/localization`; route params validated with the shared `localeSchema` (ADR-0004).
 */
import { type Locale } from '@habit/localization';
import { localeSchema } from '@habit/shared-validation';

export {
  defaultLocale,
  getDirection,
  getIntlLocale,
  locales,
  type Direction,
  type Locale,
} from '@habit/localization';

/** Validates a `[locale]` route segment; `null` means "not a supported locale" (→ 404). */
export function parseLocale(segment: string): Locale | null {
  const result = localeSchema.safeParse(segment);
  return result.success ? result.data : null;
}
