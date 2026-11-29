'use client';

import type { CalendarSystem } from '@habit/localization';
import type { HabitWeek } from '@habit/shared-types';
import { cn } from '@habit/ui';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useMemo, useRef, type PointerEvent } from 'react';
import { dayHeader, longDate, weekDates } from '@/lib/habits/format';
import { dayProgress, swipeStep, type WeekStep } from '@/lib/habits/mobile';
import { getDirection, type Locale } from '@/lib/i18n/config';

/**
 * The phone layout's compact week (backlog P3-08, ADR-0036): seven day buttons in the user's week
 * start and calendar (Solar Hijri with Persian digits in fa), the selected day pressed, today
 * marked (`aria-current="date"`), each with a small ring of the day's progress. A horizontal swipe
 * changes the week — content follows the finger, so the direction mirrors in RTL (`swipeStep`).
 * Swiping is an extra: the previous/next buttons beside the title do the same for keyboard,
 * switch and screen-reader users. `touch-action: pan-y` keeps vertical page scrolling native.
 */
export function WeekStrip({
  week,
  calendar,
  selected,
  canGoNext,
  onSelect,
  onStep,
}: {
  week: HabitWeek;
  calendar: CalendarSystem;
  selected: number;
  canGoNext: boolean;
  onSelect: (index: number) => void;
  onStep: (step: WeekStep) => void;
}) {
  const t = useTranslations('habits.mobile');
  const format = useFormatter();
  const locale = useLocale() as Locale;
  const dir = getDirection(locale);
  const start = useRef<{ id: number; x: number; y: number } | null>(null);
  const swiped = useRef(false);
  const hintId = useId();

  const days = useMemo(
    () =>
      weekDates(week.from).map((date, index) => ({
        date,
        index,
        ...dayHeader(date, locale, calendar, locale === 'fa' ? 'narrow' : 'short'),
        long: longDate(date, locale, calendar),
        ...dayProgress(week.habits, index),
      })),
    [week, locale, calendar],
  );

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    start.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
    swiped.current = false;
  };
  const onPointerUp = (event: PointerEvent<HTMLDivElement>) => {
    const from = start.current;
    start.current = null;
    if (!from || from.id !== event.pointerId) return;
    const step = swipeStep(event.clientX - from.x, event.clientY - from.y, dir);
    if (!step || (step === 'next' && !canGoNext)) return;
    // The click that ends this gesture must not also select a day.
    swiped.current = true;
    onStep(step);
  };

  return (
    <div
      role="group"
      aria-label={t('days')}
      aria-describedby={hintId}
      data-week-strip=""
      className="touch-pan-y select-none"
      onPointerDown={onPointerDown}
      onPointerUp={onPointerUp}
      onPointerCancel={() => {
        start.current = null;
      }}
      onClickCapture={(event) => {
        if (swiped.current) {
          swiped.current = false;
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      <p id={hintId} className="sr-only">
        {t('swipeHint')}
      </p>
      <ul className="grid grid-cols-7">
        {days.map((day) => {
          const isSelected = day.index === selected;
          const isToday = day.date === week.today;
          const rate = day.scheduled === 0 ? 0 : day.completed / day.scheduled;
          const label =
            day.scheduled === 0
              ? t('dayNothing', { day: day.long })
              : t('dayLabel', {
                  day: day.long,
                  completed: format.number(day.completed),
                  scheduled: format.number(day.scheduled),
                });
          return (
            <li key={day.date} className="flex justify-center">
              <button
                type="button"
                aria-pressed={isSelected}
                aria-current={isToday ? 'date' : undefined}
                aria-label={label}
                data-strip-day={day.date}
                data-selected={isSelected || undefined}
                data-today={isToday || undefined}
                onClick={() => onSelect(day.index)}
                className={cn(
                  'flex min-h-16 w-full min-w-11 flex-col items-center justify-center gap-0.5 rounded-lg px-0.5 py-1 text-xs outline-none focus-visible:ring-[3px] focus-visible:ring-accent/60 motion-safe:transition-colors',
                  isSelected
                    ? 'bg-accent text-accent-foreground'
                    : isToday
                      ? 'bg-accent/15 text-text-primary'
                      : 'text-text-secondary hover:bg-surface-secondary',
                )}
              >
                <span aria-hidden="true" className="leading-tight">
                  {day.weekday}
                </span>
                <span
                  aria-hidden="true"
                  className="text-base leading-tight font-semibold tabular-nums"
                >
                  {day.day}
                </span>
                <span
                  aria-hidden="true"
                  className={cn(
                    'mt-0.5 h-1 w-6 overflow-hidden rounded-full',
                    isSelected ? 'bg-accent-foreground/30' : 'bg-border',
                  )}
                >
                  <span
                    className={cn(
                      'block h-full rounded-full',
                      isSelected ? 'bg-accent-foreground' : 'bg-accent',
                    )}
                    style={{ inlineSize: `${Math.round(rate * 100)}%` }}
                  />
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
