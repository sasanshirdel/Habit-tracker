'use client';

import type { CalendarSystem } from '@habit/localization';
import type { HabitWeek, HabitWeekRow } from '@habit/shared-types';
import { Button } from '@habit/ui';
import { ChevronLeftIcon, ChevronRightIcon, PlusIcon } from 'lucide-react';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useMemo, useState, type ReactNode } from 'react';
import { longDate, weekDates } from '@/lib/habits/format';
import { dayProgress, selectedIndexOf, type WeekStep } from '@/lib/habits/mobile';
import type { CellChange } from '@/lib/habits/optimistic';
import type { Locale } from '@/lib/i18n/config';
import { HabitCard } from './habit-card';
import type { RowAction } from './habit-row';
import { WeekStrip } from './week-strip';

/**
 * The habits screen below the `md` breakpoint (backlog P3-08, ADR-0036): the week title with
 * previous/next (44 px), the swipeable week strip, the selected day's progress, the category
 * filter, one card per habit for the selected day and a floating "New habit" button that stays
 * above the bottom bar and the home indicator. Data, check-ins and dialogs come from `HabitsView`,
 * shared with the matrix.
 */
export function HabitsMobile({
  week,
  calendar,
  titleId,
  rangeLabel,
  isCurrentWeek,
  canGoNext,
  filter,
  empty,
  onStep,
  onThisWeek,
  onCreate,
  onCheckIn,
  onAction,
}: {
  week: HabitWeek;
  calendar: CalendarSystem;
  titleId: string;
  rangeLabel: string;
  isCurrentWeek: boolean;
  canGoNext: boolean;
  /** The category filter control (shared with the matrix toolbar). */
  filter: ReactNode;
  /** Shown instead of the cards when there are no habits (or none in the category). */
  empty: ReactNode | null;
  onStep: (step: WeekStep) => void;
  onThisWeek: () => void;
  onCreate: () => void;
  onCheckIn: (change: CellChange) => void;
  onAction: (action: RowAction, row: HabitWeekRow) => void;
}) {
  const t = useTranslations('habits');
  const format = useFormatter();
  const locale = useLocale() as Locale;
  // The picked day (0..6) survives week changes: the previous week opens on the same weekday.
  const [picked, setPicked] = useState<number | null>(null);
  const index = selectedIndexOf(week, picked);
  const dates = useMemo(() => weekDates(week.from), [week.from]);
  const dateLabel = longDate(dates[index]!, locale, calendar);
  const progress = dayProgress(week.habits, index);
  const PrevIcon = locale === 'fa' ? ChevronRightIcon : ChevronLeftIcon;
  const NextIcon = locale === 'fa' ? ChevronLeftIcon : ChevronRightIcon;
  // Keep the weekday when the week changes (Saturday → the previous Saturday).
  const step = (to: WeekStep) => {
    setPicked(index);
    onStep(to);
  };

  return (
    <div className="flex flex-col gap-4" data-habits-mobile="">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-1" role="group" aria-label={t('week.navigation')}>
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label={t('week.previous')}
            data-week-nav="previous"
            onClick={() => step('previous')}
          >
            <PrevIcon aria-hidden="true" className="size-5" />
          </Button>
          <h2
            id={titleId}
            className="min-w-0 flex-1 truncate text-center text-base font-semibold text-text-primary"
            aria-live="polite"
            data-week-range={week.from}
          >
            {rangeLabel}
          </h2>
          <Button
            variant="ghost"
            size="icon"
            className="size-11"
            aria-label={t('week.next')}
            data-week-nav="next"
            disabled={!canGoNext}
            onClick={() => step('next')}
          >
            <NextIcon aria-hidden="true" className="size-5" />
          </Button>
        </div>
        <WeekStrip
          week={week}
          calendar={calendar}
          selected={index}
          canGoNext={canGoNext}
          onSelect={setPicked}
          onStep={step}
        />
      </div>

      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p
            className="truncate text-sm font-semibold text-text-primary"
            data-selected-day={dates[index]}
          >
            {dateLabel}
          </p>
          <p className="text-xs text-text-secondary" data-day-progress="">
            {progress.scheduled === 0
              ? t('mobile.nothingScheduled')
              : t('mobile.dayProgress', {
                  completed: format.number(progress.completed),
                  scheduled: format.number(progress.scheduled),
                })}
          </p>
        </div>
        {isCurrentWeek ? null : (
          <Button
            variant="outline"
            size="lg"
            className="shrink-0"
            data-week-nav="today"
            onClick={() => {
              setPicked(null);
              onThisWeek();
            }}
          >
            {t('week.thisWeek')}
          </Button>
        )}
      </div>

      {filter}

      {empty ?? (
        <ul
          aria-label={t('mobile.cards', { day: dateLabel })}
          className="flex flex-col gap-3 pb-20"
          data-habit-cards={dates[index]}
        >
          {week.habits.map((row) => (
            <HabitCard
              key={row.habit.id}
              row={row}
              index={index}
              dateLabel={dateLabel}
              locale={locale}
              onCheckIn={onCheckIn}
              onAction={onAction}
            />
          ))}
        </ul>
      )}
      {week.truncated ? (
        <p className="text-sm text-text-secondary">{t('matrix.truncated')}</p>
      ) : null}

      <Button
        size="icon"
        className="fixed end-4 bottom-[calc(5rem+env(safe-area-inset-bottom))] z-30 size-14 rounded-full shadow-lg [&_svg:not([class*='size-'])]:size-6"
        aria-label={t('newHabit')}
        data-new-habit=""
        onClick={onCreate}
      >
        <PlusIcon aria-hidden="true" />
      </Button>
    </div>
  );
}
