'use client';

import type { HabitActivityItem, HabitWeekRow } from '@habit/shared-types';
import { getIntlCalendar, getIntlLocale, type CalendarSystem } from '@habit/localization';
import { Alert, Button } from '@habit/ui';
import {
  CalendarClockIcon,
  CheckIcon,
  CircleSlashIcon,
  type LucideIcon,
  NotebookPenIcon,
  SkipForwardIcon,
  SparklesIcon,
} from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useErrorMessage } from '@/lib/api/error-messages';
import { formatDuration, longDate } from '@/lib/habits/format';
import { useHabitActivity } from '@/lib/habits/detail-queries';
import type { Locale } from '@/lib/i18n/config';
import { isYesNo } from '../day-cell';

/** An instant in the user's time zone and calendar: "29 Nov 2026, 14:05" / "۸ آذر ۱۴۰۵، ۱۴:۰۵". */
export function formatInstant(
  at: string,
  locale: Locale,
  calendar: CalendarSystem,
  timeZone: string,
): string {
  return new Intl.DateTimeFormat(getIntlLocale(locale), {
    calendar: getIntlCalendar(calendar),
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone,
  }).format(new Date(at));
}

const ICONS: Record<string, LucideIcon> = {
  created: SparklesIcon,
  set: CheckIcon,
  skip: SkipForwardIcon,
  clear: CircleSlashIcon,
  schedule_change: CalendarClockIcon,
  note: NotebookPenIcon,
};

/**
 * Recent activity of the habit detail page (backlog P3-09, ADR-0037): the habit's creation,
 * check-ins that changed a day, schedule changes and notes, newest first, from
 * `GET /habits/{id}/activity` (read from the existing records, never stored), page by page.
 */
export function HabitActivity({
  row,
  timeZone,
  calendar,
  locale,
}: {
  row: HabitWeekRow;
  timeZone: string;
  calendar: CalendarSystem;
  locale: Locale;
}) {
  const t = useTranslations('habits.detail.activity');
  const tHabits = useTranslations('habits');
  const errorMessage = useErrorMessage();
  const activity = useHabitActivity(row.habit.id);
  const items = activity.data?.pages.flatMap((p) => p.data) ?? [];
  const day = (date: string) => longDate(date, locale, calendar);
  const amount = (value: number) =>
    row.habit.type === 'duration'
      ? formatDuration(value, locale)
      : new Intl.NumberFormat(getIntlLocale(locale), { maximumFractionDigits: 3 }).format(value);
  const unit = row.habit.unit ?? (row.habit.type === 'negative' ? tHabits('units.lapses') : '');

  const describe = (item: HabitActivityItem): string => {
    switch (item.kind) {
      case 'created':
        return t('created', { day: day(item.startsOn) });
      case 'check_in':
        if (item.action === 'skip') return t('skipped', { day: day(item.localDate) });
        if (item.action === 'clear') return t('cleared', { day: day(item.localDate) });
        if (isYesNo(row)) {
          return (item.value ?? 0) >= 1
            ? t('done', { day: day(item.localDate) })
            : t('notDone', { day: day(item.localDate) });
        }
        return t('recorded', {
          value: [amount(item.value ?? 0), unit].filter(Boolean).join(' '),
          day: day(item.localDate),
        });
      case 'schedule_change':
        return item.isCorrection
          ? t('correction', { day: day(item.effectiveFrom) })
          : t('schedule', { day: day(item.effectiveFrom) });
      case 'note':
        return item.localDate ? t('noteForDay', { day: day(item.localDate) }) : t('note');
    }
  };

  if (activity.isPending) return <p className="text-sm text-text-secondary">{t('loading')}</p>;
  if (activity.isError) return <Alert tone="danger">{errorMessage(activity.error)}</Alert>;
  return (
    <div className="flex flex-col gap-3" data-habit-activity="">
      <ol className="flex flex-col" aria-label={t('listLabel')}>
        {items.map((item) => {
          const Icon = ICONS[item.kind === 'check_in' ? item.action : item.kind] ?? CheckIcon;
          const detail =
            item.kind === 'note'
              ? item.body
              : item.kind === 'schedule_change' && item.reason
                ? item.reason
                : null;
          return (
            <li
              key={`${item.kind}:${item.id}`}
              data-activity={item.kind}
              className="flex gap-3 border-b border-border py-2.5 last:border-b-0"
            >
              <span
                aria-hidden="true"
                className="mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-secondary text-text-secondary"
              >
                <Icon className="size-3.5" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-sm text-text-primary">{describe(item)}</p>
                {detail ? (
                  <p dir="auto" className="line-clamp-2 text-sm break-words text-text-secondary">
                    {detail}
                  </p>
                ) : null}
                <p className="text-xs text-text-secondary">
                  <time dateTime={item.at}>
                    {formatInstant(item.at, locale, calendar, timeZone)}
                  </time>
                </p>
              </div>
            </li>
          );
        })}
      </ol>
      {activity.hasNextPage ? (
        <Button
          variant="outline"
          className="self-start max-md:h-11"
          disabled={activity.isFetchingNextPage}
          onClick={() => void activity.fetchNextPage()}
        >
          {t('more')}
        </Button>
      ) : null}
    </div>
  );
}
