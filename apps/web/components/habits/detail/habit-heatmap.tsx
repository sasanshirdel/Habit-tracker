'use client';

import type { HabitStatusRange, HabitWeekRow } from '@habit/shared-types';
import { addDays } from '@habit/habit-engine';
import { cn } from '@habit/ui';
import { useFormatter, useTranslations } from 'next-intl';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { cellLookOf, valueLabel } from '../day-cell';
import {
  dayIndex,
  heatLevelOf,
  heatmapColumns,
  heatSummary,
  weekOf,
  type HeatLevel,
  type PeriodOptions,
} from '@/lib/habits/detail';
import { dayHeader, longDate } from '@/lib/habits/format';
import type { Locale } from '@/lib/i18n/config';

const HATCH: CSSProperties = {
  backgroundImage: 'repeating-linear-gradient(45deg, currentColor 0 1.5px, transparent 1.5px 4px)',
};

/** Classes of each level (design tokens only); missed is hatched, skipped dashed, paused dotted. */
export const HEAT_CLASSES: Record<string, string> = {
  '4': 'bg-accent border-accent',
  '3': 'bg-accent/70 border-accent/70',
  '2': 'bg-accent/45 border-accent/45',
  '1': 'bg-accent/20 border-accent/40',
  '0': 'bg-surface-secondary border-border-strong',
  missed: 'bg-danger/10 border-danger/60 text-danger/70',
  skipped: 'bg-transparent border-dashed border-text-secondary',
  paused: 'bg-surface-secondary border-dotted border-text-secondary',
  none: 'bg-transparent border-border',
  untracked: 'bg-border/40 border-transparent',
};

export function HeatSwatch({ level, className }: { level: HeatLevel; className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-heat={String(level)}
      className={cn(
        'inline-block size-3 shrink-0 rounded-[3px] border',
        HEAT_CLASSES[String(level)],
        className,
      )}
      style={level === 'missed' ? HATCH : undefined}
    />
  );
}

/**
 * The heatmap of the habit detail page (backlog P3-09): the last 366 days in week columns (user's
 * week start), mirrored in RTL. Accessible: an ARIA grid (weekday rows × week columns) with one
 * tab stop and arrow-key navigation (Left/Right = a week, following the reading direction;
 * Up/Down = a day; Home/End = first/last day), every cell named with its date and status, a
 * legend in words, distinct patterns for missed/skipped/paused (never colour alone) and a
 * screen-reader summary of the year.
 */
export function HabitHeatmap({
  row,
  data,
  options,
  locale,
}: {
  row: HabitWeekRow;
  data: HabitStatusRange;
  options: PeriodOptions;
  locale: Locale;
}) {
  const t = useTranslations('habits');
  const format = useFormatter();
  const columns = useMemo(
    () => heatmapColumns(data.from, data.to, options),
    [data.from, data.to, options],
  );
  const weekdays = useMemo(
    () =>
      weekOf(data.to, options).map((d) => dayHeader(d, locale, options.calendar, 'narrow').weekday),
    [data.to, options, locale],
  );
  const summary = heatSummary(data.days);
  const [active, setActive] = useState(data.to);
  const scroller = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const rtl = locale === 'fa';

  useEffect(() => {
    // Start scrolled to the most recent weeks (the inline end).
    const el = scroller.current;
    if (el) el.scrollLeft = rtl ? -el.scrollWidth : el.scrollWidth;
  }, [rtl]);

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step: Record<string, number> = {
      ArrowUp: -1,
      ArrowDown: 1,
      ArrowRight: rtl ? -7 : 7,
      ArrowLeft: rtl ? 7 : -7,
    };
    let next: string | null = null;
    if (event.key in step) next = addDays(active, step[event.key]!);
    else if (event.key === 'Home') next = data.from;
    else if (event.key === 'End') next = data.to;
    if (next === null) return;
    event.preventDefault();
    if (next < data.from || next > data.to) return;
    setActive(next);
    grid.current?.querySelector<HTMLElement>(`[data-heat-date="${next}"]`)?.focus();
  };

  const levels: HeatLevel[] = [0, 1, 2, 3, 4];
  return (
    <div className="flex flex-col gap-3" data-heatmap="">
      <p className="sr-only" data-heatmap-summary="">
        {t('detail.heatmap.summary', {
          completed: summary.completed,
          missed: summary.missed,
          skipped: summary.skipped,
          from: longDate(data.from, locale, options.calendar),
          to: longDate(data.to, locale, options.calendar),
        })}
      </p>
      <div ref={scroller} className="overflow-x-auto pb-1">
        <div
          ref={grid}
          role="grid"
          aria-label={t('detail.heatmap.label', { habit: row.habit.name })}
          aria-readonly="true"
          onKeyDown={move}
          className="inline-flex flex-col gap-[3px]"
        >
          {weekdays.map((weekday, r) => (
            <div role="row" key={r} className="flex items-center gap-[3px]">
              <span
                role="rowheader"
                className={cn(
                  'w-5 shrink-0 pe-1 text-[10px] leading-3 text-text-secondary',
                  r % 2 === 1 && 'text-transparent',
                )}
              >
                {weekday}
              </span>
              {columns.map((column, c) => {
                const date = column[r] ?? null;
                if (!date) {
                  return <span role="gridcell" key={c} className="size-3 shrink-0" />;
                }
                const day = data.days[dayIndex(data.from, date)];
                if (!day) return <span role="gridcell" key={c} className="size-3 shrink-0" />;
                const level = heatLevelOf(day);
                const look = cellLookOf(day);
                const label = [
                  longDate(date, locale, options.calendar),
                  t(`status.${look}`),
                  valueLabel(row, day, locale, t),
                ]
                  .filter(Boolean)
                  .join(', ');
                return (
                  <span
                    role="gridcell"
                    key={c}
                    tabIndex={date === active ? 0 : -1}
                    aria-label={label}
                    data-heat-date={date}
                    data-status={look}
                    onFocus={() => setActive(date)}
                    className="shrink-0 rounded-[3px] outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-background"
                  >
                    <HeatSwatch level={level} className="block" />
                  </span>
                );
              })}
            </div>
          ))}
        </div>
      </div>
      <div
        className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-text-secondary"
        aria-label={t('detail.heatmap.legend')}
        role="group"
      >
        <span className="inline-flex items-center gap-1">
          {t('detail.heatmap.less')}
          {levels.map((l) => (
            <HeatSwatch key={l} level={l} />
          ))}
          {t('detail.heatmap.more')}
          <span className="sr-only">{t('detail.heatmap.levelsHint')}</span>
        </span>
        {(['missed', 'skipped', 'paused', 'none', 'untracked'] as const).map((l) => (
          <span key={l} className="inline-flex items-center gap-1">
            <HeatSwatch level={l} />
            {t(`detail.heatmap.legendItems.${l}`)}
          </span>
        ))}
        <span className="ms-auto tabular-nums" aria-hidden="true">
          {t('detail.heatmap.counts', {
            completed: format.number(summary.completed),
            missed: format.number(summary.missed),
          })}
        </span>
      </div>
    </div>
  );
}
