'use client';

import type { HabitDayStatus, HabitWeekRow } from '@habit/shared-types';
import { getIntlCalendar, getIntlLocale, type CalendarSystem } from '@habit/localization';
import { Button, cn, Popover, PopoverContent, PopoverTrigger } from '@habit/ui';
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useMemo, useState } from 'react';
import { cellLookOf, isYesNo, LOOK_CLASSES, LookIcon, ValueEditor, valueLabel } from '../day-cell';
import {
  dayIndex,
  monthGrid,
  monthRange,
  shiftMonth,
  weekOf,
  type PeriodOptions,
} from '@/lib/habits/detail';
import { dayHeader, longDate } from '@/lib/habits/format';
import { isEditableDay, type CellChange } from '@/lib/habits/optimistic';
import { useHabitStatuses } from '@/lib/habits/detail-queries';
import type { Locale } from '@/lib/i18n/config';

const monthTitle = (date: string, locale: Locale, calendar: CalendarSystem) =>
  new Intl.DateTimeFormat(getIntlLocale(locale), {
    calendar: getIntlCalendar(calendar),
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${date}T12:00:00Z`));

/**
 * The history calendar of the habit detail page (backlog P3-09): one month in the user's calendar
 * (Solar Hijri or Gregorian months, the user's week start, the locale's digits), each day showing
 * its status as an icon, a colour and an accessible name. A past or today's day opens the
 * matrix's editors — Done/Skip/Clear for yes/no habits, the value editor for amounts — and the
 * API's refusal rules apply (ADR-0031): future days, untracked days and archived habits are
 * inert. Navigation stops at the current month.
 */
export function HistoryCalendar({
  row,
  today,
  options,
  locale,
  archived,
  pendingDate,
  onCheckIn,
}: {
  row: HabitWeekRow;
  today: string;
  options: PeriodOptions;
  locale: Locale;
  archived: boolean;
  pendingDate: string | null;
  onCheckIn: (change: CellChange) => void;
}) {
  const t = useTranslations('habits');
  const [anchor, setAnchor] = useState(today);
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
  const statuses = useHabitStatuses(row.habit.id, start, end);
  const isCurrent = today >= start && today <= end;
  const title = monthTitle(start, locale, options.calendar);
  const data = statuses.data && statuses.data.from === start ? statuses.data : null;

  return (
    <div className="flex flex-col gap-3" data-history-calendar="">
      <div className="flex items-center justify-between gap-2">
        <h3
          className="text-base font-semibold text-text-primary"
          aria-live="polite"
          data-month={start}
        >
          {title}
        </h3>
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label={t('detail.calendar.previous')}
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
            {t('detail.calendar.current')}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label={t('detail.calendar.next')}
            disabled={isCurrent}
            onClick={() => setAnchor(shiftMonth(anchor, 1, options))}
          >
            <ChevronRightIcon aria-hidden="true" className="size-4 rtl:-scale-x-100" />
          </Button>
        </div>
      </div>
      <table className="w-full table-fixed border-separate border-spacing-1" aria-label={title}>
        <thead>
          <tr>
            {headers.map((h, i) => (
              <th key={i} scope="col" className="text-xs font-medium text-text-secondary">
                {/* Persian short weekdays are whole words: one letter on phones (as P3-08). */}
                <span className="max-md:hidden">{h.short}</span>
                <span className="md:hidden">{h.narrow}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody aria-busy={statuses.isFetching}>
          {weeks.map((week, w) => (
            <tr key={w}>
              {week.map((date, i) => {
                if (!date) return <td key={i} />;
                const day = data ? (data.days[dayIndex(data.from, date)] ?? null) : null;
                return (
                  <td key={date} className="text-center">
                    <CalendarDay
                      row={row}
                      date={date}
                      day={day}
                      locale={locale}
                      calendar={options.calendar}
                      archived={archived}
                      pending={pendingDate === date}
                      onCheckIn={onCheckIn}
                    />
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-xs text-text-secondary">
        {archived ? t('detail.calendar.archivedHint') : t('detail.calendar.editHint')}
      </p>
    </div>
  );
}

function CalendarDay({
  row,
  date,
  day,
  locale,
  calendar,
  archived,
  pending,
  onCheckIn,
}: {
  row: HabitWeekRow;
  date: string;
  day: HabitDayStatus | null;
  locale: Locale;
  calendar: CalendarSystem;
  archived: boolean;
  pending: boolean;
  onCheckIn: (change: CellChange) => void;
}) {
  const t = useTranslations('habits');
  const [open, setOpen] = useState(false);
  const dateLabel = longDate(date, locale, calendar);
  const dayNumber = dayHeader(date, locale, calendar).day;
  const look = day ? cellLookOf(day) : null;
  const editable = day !== null && !archived && !pending && isEditableDay(day);
  const value = day ? valueLabel(row, day, locale, t) : null;
  const label = [
    dateLabel,
    look ? t(`status.${look}`) : null,
    value,
    pending ? t('detail.calendar.saving') : null,
  ]
    .filter(Boolean)
    .join(', ');
  const trigger = (
    <button
      type="button"
      data-calendar-day={date}
      data-status={look ?? 'loading'}
      aria-label={label}
      aria-disabled={editable ? undefined : true}
      aria-haspopup={editable ? 'dialog' : undefined}
      className={cn(
        'relative inline-flex h-12 w-full max-w-14 flex-col items-center justify-center gap-0.5 rounded-md border text-xs tabular-nums outline-none focus-visible:ring-[3px] focus-visible:ring-accent/60',
        look ? LOOK_CLASSES[look] : 'border-border bg-surface-secondary text-text-secondary',
        editable ? 'cursor-pointer hover:border-accent' : 'cursor-default',
        pending && 'animate-pulse motion-reduce:animate-none',
      )}
    >
      <span aria-hidden="true" className="font-semibold">
        {dayNumber}
      </span>
      {look ? (
        <span aria-hidden="true" className="[&>svg]:size-3">
          <LookIcon look={look} />
        </span>
      ) : null}
    </button>
  );
  if (!editable || !day) return trigger;
  const done = (change: CellChange | null) => {
    setOpen(false);
    if (change) onCheckIn(change);
  };
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      {open ? (
        <PopoverContent aria-label={t('editor.title', { habit: row.habit.name, day: dateLabel })}>
          {isYesNo(row) ? (
            <YesNoEditor row={row} day={day} dateLabel={dateLabel} onDone={done} />
          ) : (
            <ValueEditor row={row} day={day} locale={locale} dateLabel={dateLabel} onDone={done} />
          )}
        </PopoverContent>
      ) : null}
    </Popover>
  );
}

/** Done / Skip / Clear for a yes/no habit's past day (the matrix toggles with one tap instead). */
function YesNoEditor({
  row,
  day,
  dateLabel,
  onDone,
}: {
  row: HabitWeekRow;
  day: HabitDayStatus;
  dateLabel: string;
  onDone: (change: CellChange | null) => void;
}) {
  const t = useTranslations('habits');
  const base = { habitId: row.habit.id, date: day.date };
  const isDone = day.record !== null && !day.record.skipped && (day.record.value ?? 0) >= 1;
  const canSkip =
    (day.scheduleState === 'due' || day.scheduleState === 'flexible') && !day.record?.skipped;
  return (
    <div className="flex flex-col gap-3" data-yes-no-editor="">
      <div className="flex flex-col gap-1">
        <p className="text-sm font-semibold text-text-primary">{row.habit.name}</p>
        <p className="text-xs text-text-secondary">{dateLabel}</p>
      </div>
      <div className="flex flex-wrap gap-2">
        {!isDone ? (
          <Button size="sm" autoFocus onClick={() => onDone({ ...base, action: 'set', value: 1 })}>
            {t('detail.calendar.markDone')}
          </Button>
        ) : null}
        {canSkip ? (
          <Button size="sm" variant="outline" onClick={() => onDone({ ...base, action: 'skip' })}>
            {t('editor.skip')}
          </Button>
        ) : null}
        {day.record ? (
          <Button size="sm" variant="ghost" onClick={() => onDone({ ...base, action: 'clear' })}>
            {t('editor.clear')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
