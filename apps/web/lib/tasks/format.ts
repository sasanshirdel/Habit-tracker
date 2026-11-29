import { getIntlCalendar, getIntlLocale, type CalendarSystem } from '@habit/localization';
import type { Locale } from '@/lib/i18n/config';

/**
 * A local ISO date as a short date in the user's calendar (Solar Hijri with Persian digits in fa):
 * "Mon, Dec 7" / "دوشنبه ۱۶ آذر". Formatted at noon UTC so the day never shifts (ADR-0028).
 */
export function shortDate(date: string, locale: Locale, calendar: CalendarSystem): string {
  return new Intl.DateTimeFormat(getIntlLocale(locale), {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    calendar: getIntlCalendar(calendar),
    timeZone: 'UTC',
  }).format(new Date(`${date}T12:00:00Z`));
}
