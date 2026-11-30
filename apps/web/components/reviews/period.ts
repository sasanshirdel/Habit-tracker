import type { CalendarSystem } from '@habit/localization';
import type { Locale } from '@/lib/i18n/config';
import { shortDate } from '@/lib/tasks/format';

/** "Mon, Jan 5" for a day, "Mon, Jan 5 – Sun, Jan 11" for a week, in the user's calendar. */
export function periodLabel(
  period: { periodStart: string; periodEnd: string },
  locale: Locale,
  calendar: CalendarSystem,
  range: (from: string, to: string) => string,
): string {
  const from = shortDate(period.periodStart, locale, calendar);
  if (period.periodEnd === period.periodStart) return from;
  return range(from, shortDate(period.periodEnd, locale, calendar));
}
