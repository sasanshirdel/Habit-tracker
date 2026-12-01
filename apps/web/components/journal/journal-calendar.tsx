'use client';

import { getIntlCalendar, getIntlLocale, type CalendarSystem } from '@habit/localization';
import { Button, cn } from '@habit/ui';
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useMemo, useState } from 'react';
import { monthGrid, monthRange, shiftMonth, weekOf, type PeriodOptions } from '@/lib/habits/detail';
import { dayHeader, longDate } from '@/lib/habits/format';
import type { Locale } from '@/lib/i18n/config';
import { useJournalCalendar } from '@/lib/journal/queries';

const monthTitle = (date: string, locale: Locale, calendar: CalendarSystem) =>
  new Intl.DateTimeFormat(getIntlLocale(locale), {
    calendar: getIntlCalendar(calendar),
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${date}T12:00:00Z`));

/**
 * The journal's month calendar (backlog P5-03, ADR-0051): one month in the user's calendar
 * (Solar Hijri or Gregorian months, the user's week start, the locale's digits); days with
 * entries carry a mark and their count in the accessible name. Choosing a day lists its entries.
 */
export function JournalCalendar({
  today,
  selected,
  options,
  onSelect,
}: {
  today: string;
  selected: string | null;
  options: PeriodOptions;
  onSelect: (date: string | null) => void;
}) {
  const t = useTranslations('journal');
  const locale = useLocale() as Locale;
  const [anchor, setAnchor] = useState(selected ?? today);
  const { start, end } = monthRange(anchor, options);
  const weeks = useMemo(() => monthGrid(anchor, options), [anchor, options]);
  const headers = useMemo(
    () =>
      weekOf(today, options).map((d) => ({
        short: dayHeader(d, locale, options.calendar).weekday,
        narrow: dayHeader(d, locale, options.calendar, 'narrow').weekday,
      })),
    [today, options, locale],
  );
  const counts = useJournalCalendar(start, end);
  const byDate = new Map(
    counts.data && counts.data.from === start ? counts.data.days.map((d) => [d.date, d.count]) : [],
  );
  const title = monthTitle(start, locale, options.calendar);
  const isCurrent = today >= start && today <= end;

  return (
    <section
      className="flex flex-col gap-3"
      aria-label={t('calendar.label')}
      data-journal-calendar=""
    >
      <div className="flex items-center justify-between gap-2">
        <h2
          className="text-base font-semibold text-text-primary"
          aria-live="polite"
          data-month={start}
        >
          {title}
        </h2>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label={t('calendar.previous')}
            onClick={() => setAnchor(shiftMonth(anchor, -1, options))}
          >
            <ChevronLeftIcon aria-hidden="true" className="size-4 rtl:-scale-x-100" />
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="max-md:h-11"
            disabled={isCurrent}
            onClick={() => setAnchor(today)}
          >
            {t('calendar.current')}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label={t('calendar.next')}
            onClick={() => setAnchor(shiftMonth(anchor, 1, options))}
          >
            <ChevronRightIcon aria-hidden="true" className="size-4 rtl:-scale-x-100" />
          </Button>
        </div>
      </div>
      <table
        className="w-full table-fixed border-separate border-spacing-0 md:border-spacing-1"
        aria-label={title}
      >
        <thead>
          <tr>
            {headers.map((h, i) => (
              <th key={i} scope="col" className="text-xs font-medium text-text-secondary">
                {/* The calendar is a narrow column on every screen: one-letter weekdays. */}
                <span aria-hidden="true">{h.narrow}</span>
                <span className="sr-only">{h.short}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody aria-busy={counts.isFetching}>
          {weeks.map((week, w) => (
            <tr key={w}>
              {week.map((date, i) => {
                if (!date) return <td key={i} />;
                const count = byDate.get(date) ?? 0;
                const isSelected = selected === date;
                return (
                  <td key={date} className="text-center">
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      aria-label={t('calendar.day', {
                        day: longDate(date, locale, options.calendar),
                        count,
                      })}
                      data-date={date}
                      data-count={count}
                      onClick={() => onSelect(isSelected ? null : date)}
                      className={cn(
                        'relative mx-auto flex h-11 w-full min-w-11 max-w-12 flex-col items-center justify-center rounded-md text-sm text-text-primary outline-none hover:bg-surface-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50',
                        count > 0 && 'font-semibold',
                        date === today && 'border border-border-strong',
                        isSelected && 'bg-accent text-accent-foreground hover:bg-accent/90',
                      )}
                    >
                      <span aria-hidden="true">
                        {dayHeader(date, locale, options.calendar).day}
                      </span>
                      {count > 0 && (
                        <span
                          aria-hidden="true"
                          className={cn(
                            'absolute bottom-1 size-1.5 rounded-full',
                            isSelected ? 'bg-accent-foreground' : 'bg-accent',
                          )}
                        />
                      )}
                    </button>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
