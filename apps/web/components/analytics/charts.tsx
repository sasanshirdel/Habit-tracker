'use client';

import { addDays } from '@habit/habit-engine';
import { getIntlCalendar, type CalendarSystem } from '@habit/localization';
import type { AnalyticsGranularity } from '@habit/shared-types';
import { cn } from '@habit/ui';
import { useFormatter, useTranslations } from 'next-intl';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { HeatSwatch } from '@/components/habits/detail/habit-heatmap';
import { heatLevel, type TrendPoint, type WeekdayRow } from '@/lib/analytics/dashboard';
import { heatmapColumns, weekOf, type PeriodOptions } from '@/lib/habits/detail';
import { dayHeader, longDate } from '@/lib/habits/format';
import type { Locale } from '@/lib/i18n/config';

/**
 * Charts of the performance dashboard (backlog P6-02, ADR-0056): plain HTML / CSS with no chart
 * dependency, as the focus and goal charts (ADR-0037, ADR-0050). Bars are flex items, so they
 * follow the reading direction by themselves (time runs right to left in fa). Every chart has
 * an accessible name, a text summary, and a data table behind "Show as table"; values are
 * printed as text, never told by colour alone. Nothing animates.
 */

interface DateParts {
  weekday?: 'short' | 'long' | 'narrow';
  day?: 'numeric';
  month?: 'numeric' | 'short' | 'long';
  year?: 'numeric';
}

/** Formats a local date (`YYYY-MM-DD`) in the user's calendar without shifting its day. */
export function useLocalDate(calendar: CalendarSystem) {
  const format = useFormatter();
  return (date: string, options: DateParts) =>
    format.dateTime(new Date(`${date}T12:00:00Z`), {
      ...options,
      calendar: getIntlCalendar(calendar),
      timeZone: 'UTC',
    });
}

export function usePercent() {
  const format = useFormatter();
  return (value: number | null) =>
    value === null ? '—' : format.number(value, { style: 'percent', maximumFractionDigits: 0 });
}

/** A chart's figure: title, the drawing, and its data table behind a disclosure. */
export function ChartFrame({
  name,
  title,
  summary,
  table,
  children,
  actions,
}: {
  name: string;
  title: string;
  summary: string;
  table: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
}) {
  const t = useTranslations('analytics.dashboard');
  const id = useId();
  return (
    <figure
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-surface p-4"
      aria-labelledby={`${id}-title`}
      data-dashboard-chart={name}
    >
      <figcaption className="flex flex-wrap items-center justify-between gap-2">
        <span id={`${id}-title`} className="text-base font-semibold text-text-primary">
          {title}
        </span>
        {actions}
      </figcaption>
      <p className="text-sm text-text-secondary" data-chart-summary="">
        {summary}
      </p>
      {children}
      <details className="text-sm" data-chart-table-toggle={name}>
        <summary className="flex min-h-11 cursor-pointer items-center text-sm text-text-secondary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50">
          {t('showTable')}
        </summary>
        <div className="mt-2 max-h-80 overflow-auto">{table}</div>
      </details>
    </figure>
  );
}

function Th({ children, end }: { children: ReactNode; end?: boolean }) {
  return (
    <th scope="col" className={cn('py-1 font-medium', end ? 'text-end' : 'text-start')}>
      {children}
    </th>
  );
}

// ── Completion trend ──────────────────────────────────────────────────────────────────────────

export function TrendChart({
  points,
  granularity,
  onGranularity,
  calendar,
}: {
  points: readonly TrendPoint[];
  granularity: AnalyticsGranularity;
  onGranularity: (next: AnalyticsGranularity) => void;
  calendar: CalendarSystem;
}) {
  const t = useTranslations('analytics.dashboard.trend');
  const tD = useTranslations('analytics.dashboard');
  const format = useFormatter();
  const percent = usePercent();
  const localDate = useLocalDate(calendar);
  const label = (p: TrendPoint, long: boolean): string => {
    if (granularity === 'month') {
      return localDate(p.start, long ? { month: 'long', year: 'numeric' } : { month: 'short' });
    }
    if (granularity === 'week' || long) {
      return long && granularity === 'week'
        ? tD('rangeSummary', {
            from: localDate(p.start, { day: 'numeric', month: 'short' }),
            to: localDate(p.end, { day: 'numeric', month: 'short', year: 'numeric' }),
          })
        : localDate(
            p.start,
            long
              ? { weekday: 'short', day: 'numeric', month: 'short' }
              : { day: 'numeric', month: 'numeric' },
          );
    }
    return localDate(p.start, points.length <= 7 ? { weekday: 'short' } : { day: 'numeric' });
  };
  const judged = points.filter((p) => p.rate !== null);
  const latest = judged.at(-1);
  const summary =
    judged.length === 0
      ? t('noData')
      : t('summary', {
          count: points.length,
          latest: `${label(latest!, true)}: ${percent(latest!.rate)}`,
        });
  const labelEvery = Math.max(1, Math.ceil(points.length / 8));

  return (
    <ChartFrame
      name="trend"
      title={t('title')}
      summary={summary}
      actions={
        <div
          role="group"
          aria-label={t('granularity')}
          className="flex gap-1 rounded-lg border border-border p-1"
        >
          {(['day', 'week', 'month'] as const).map((g) => (
            <button
              key={g}
              type="button"
              aria-pressed={granularity === g}
              onClick={() => onGranularity(g)}
              data-trend-granularity={g}
              className={cn(
                'inline-flex min-h-11 min-w-11 items-center justify-center rounded-md px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50',
                granularity === g
                  ? 'bg-accent/15 font-semibold text-text-primary'
                  : 'text-text-secondary hover:text-text-primary',
              )}
            >
              {t(g)}
            </button>
          ))}
        </div>
      }
      table={
        <table className="w-full text-xs" data-chart-table="trend">
          <caption className="sr-only">{tD('tableCaption', { title: t('title') })}</caption>
          <thead>
            <tr className="text-text-secondary">
              <Th>{t('period')}</Th>
              <Th end>{t('rate')}</Th>
              <Th end>{t('completed')}</Th>
              <Th end>{t('missed')}</Th>
            </tr>
          </thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.start} className="border-t border-border" data-trend-row={p.start}>
                <th scope="row" className="py-1 text-start font-normal">
                  {label(p, true)}
                </th>
                <td className="py-1 text-end tabular-nums">{percent(p.rate)}</td>
                <td className="py-1 text-end tabular-nums">{format.number(p.completed)}</td>
                <td className="py-1 text-end tabular-nums">{format.number(p.missed)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      }
    >
      <div role="img" aria-label={`${t('title')}. ${summary}`} className="flex flex-col gap-1">
        <div className="relative h-40 border-b border-border">
          {[0.5, 1].map((g) => (
            <div
              key={g}
              aria-hidden="true"
              className="absolute inset-x-0 border-t border-dashed border-border"
              style={{ bottom: `${g * 100}%` }}
            />
          ))}
          <div className="absolute inset-0 flex items-end gap-px">
            {points.map((p) => (
              <div
                key={p.start}
                className="flex h-full min-w-0 flex-1 items-end justify-center"
                data-trend-bar={p.start}
                data-rate={p.rate ?? ''}
              >
                {p.rate === null ? (
                  <span className="mb-0.5 block h-px w-3/5 max-w-6 border-t border-dashed border-text-secondary" />
                ) : (
                  <span
                    className="block w-3/5 max-w-6 rounded-t-sm bg-accent"
                    style={{ height: `${Math.max(2, p.rate * 100)}%` }}
                  />
                )}
              </div>
            ))}
          </div>
        </div>
        <div aria-hidden="true" className="flex gap-px text-[10px] text-text-secondary">
          {points.map((p, i) => (
            <span
              key={p.start}
              className="min-w-0 flex-1 overflow-visible text-center whitespace-nowrap"
            >
              {(points.length - 1 - i) % labelEvery === 0 ? label(p, false) : ''}
            </span>
          ))}
        </div>
      </div>
    </ChartFrame>
  );
}

// ── Heatmap ───────────────────────────────────────────────────────────────────────────────────

export function HeatmapChart({
  counts,
  from,
  to,
  options,
  locale,
}: {
  counts: ReadonlyMap<string, number>;
  from: string;
  to: string;
  options: PeriodOptions;
  locale: Locale;
}) {
  const t = useTranslations('analytics.dashboard.heatmap');
  const tD = useTranslations('analytics.dashboard');
  const format = useFormatter();
  const columns = useMemo(() => heatmapColumns(from, to, options), [from, to, options]);
  const weekdays = useMemo(
    () => weekOf(to, options).map((d) => dayHeader(d, locale, options.calendar, 'narrow').weekday),
    [to, options, locale],
  );
  const max = Math.max(0, ...counts.values());
  const activeDays = [...counts.values()].filter((n) => n > 0).length;
  const [active, setActive] = useState(to);
  const scroller = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const rtl = locale === 'fa';
  const fromLabel = longDate(from, locale, options.calendar);
  const toLabel = longDate(to, locale, options.calendar);
  const summary =
    activeDays === 0
      ? t('none', { from: fromLabel, to: toLabel })
      : t('summary', { days: activeDays, max: format.number(max), from: fromLabel, to: toLabel });

  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollLeft = rtl ? -el.scrollWidth : el.scrollWidth;
  }, [rtl, from, to]);

  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const step: Record<string, number> = {
      ArrowUp: -1,
      ArrowDown: 1,
      ArrowRight: rtl ? -7 : 7,
      ArrowLeft: rtl ? 7 : -7,
    };
    let next: string | null = null;
    if (event.key in step) next = addDays(active, step[event.key]!);
    else if (event.key === 'Home') next = from;
    else if (event.key === 'End') next = to;
    if (next === null) return;
    event.preventDefault();
    if (next < from || next > to) return;
    setActive(next);
    grid.current?.querySelector<HTMLElement>(`[data-heat-date="${next}"]`)?.focus();
  };
  const cellLabel = (date: string, count: number) =>
    `${longDate(date, locale, options.calendar)}: ${t('cell', { count })}`;

  return (
    <ChartFrame
      name="heatmap"
      title={t('title')}
      summary={summary}
      table={
        <table className="w-full text-xs" data-chart-table="heatmap">
          <caption className="sr-only">{tD('tableCaption', { title: t('title') })}</caption>
          <thead>
            <tr className="text-text-secondary">
              <Th>{t('date')}</Th>
              <Th end>{t('count')}</Th>
            </tr>
          </thead>
          <tbody>
            {[...counts.entries()]
              .filter(([, n]) => n > 0)
              .sort(([a], [b]) => (a < b ? 1 : -1))
              .map(([date, n]) => (
                <tr key={date} className="border-t border-border">
                  <th scope="row" className="py-1 text-start font-normal">
                    {longDate(date, locale, options.calendar)}
                  </th>
                  <td className="py-1 text-end tabular-nums">{format.number(n)}</td>
                </tr>
              ))}
          </tbody>
        </table>
      }
    >
      <div ref={scroller} className="overflow-x-auto pb-1">
        <div
          ref={grid}
          role="grid"
          aria-label={t('title')}
          aria-readonly="true"
          onKeyDown={move}
          className="inline-flex flex-col gap-[3px]"
        >
          {weekdays.map((weekday, r) => (
            <div role="row" key={r} className="flex items-center gap-[3px]">
              <span
                role="rowheader"
                className="w-5 shrink-0 pe-1 text-[10px] leading-3 text-text-secondary"
              >
                {weekday}
              </span>
              {columns.map((column, c) => {
                const date = column[r] ?? null;
                if (!date) return <span role="gridcell" key={c} className="size-3 shrink-0" />;
                const count = counts.get(date) ?? 0;
                return (
                  <span
                    role="gridcell"
                    key={c}
                    tabIndex={date === active ? 0 : -1}
                    aria-label={cellLabel(date, count)}
                    title={cellLabel(date, count)}
                    data-heat-date={date}
                    data-count={count}
                    onFocus={() => setActive(date)}
                    className="shrink-0 rounded-[3px] outline-none focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-1 focus-visible:ring-offset-background"
                  >
                    <HeatSwatch level={heatLevel(count, max)} className="block" />
                  </span>
                );
              })}
            </div>
          ))}
        </div>
      </div>
      <div
        role="group"
        aria-label={t('legend')}
        className="flex flex-wrap items-center gap-1 text-xs text-text-secondary"
      >
        {t('less')}
        {([0, 1, 2, 3, 4] as const).map((l) => (
          <HeatSwatch key={l} level={l} />
        ))}
        {t('more')}
        <span className="sr-only">{t('legendHint', { max: format.number(max) })}</span>
      </div>
    </ChartFrame>
  );
}

// ── Weekday comparison ────────────────────────────────────────────────────────────────────────

/** A local date with ISO weekday `iso` (2026-01-05 is a Monday), for weekday names. */
const dateOfIsoWeekday = (iso: number) => addDays('2026-01-05', iso - 1);

export function WeekdayChart({
  rows,
  calendar,
}: {
  rows: readonly WeekdayRow[];
  calendar: CalendarSystem;
}) {
  const t = useTranslations('analytics.dashboard.weekday');
  const tD = useTranslations('analytics.dashboard');
  const format = useFormatter();
  const percent = usePercent();
  const localDate = useLocalDate(calendar);
  const name = (iso: number) => localDate(dateOfIsoWeekday(iso), { weekday: 'long' });
  const judged = rows.filter((r) => r.rate !== null);
  const best = judged.reduce<WeekdayRow | null>(
    (b, r) => (b === null || r.rate! > b.rate! ? r : b),
    null,
  );
  const worst = judged.reduce<WeekdayRow | null>(
    (w, r) => (w === null || r.rate! < w.rate! ? r : w),
    null,
  );
  const summary =
    best && worst && best.rate === worst.rate
      ? t('summaryEven', { rate: percent(best.rate) })
      : best && worst
        ? t('summary', {
            best: `${name(best.weekday)} ${percent(best.rate)}`,
            worst: `${name(worst.weekday)} ${percent(worst.rate)}`,
          })
        : t('noData');

  return (
    <ChartFrame
      name="weekday"
      title={t('title')}
      summary={summary}
      table={
        <table className="w-full text-xs" data-chart-table="weekday">
          <caption className="sr-only">{tD('tableCaption', { title: t('title') })}</caption>
          <thead>
            <tr className="text-text-secondary">
              <Th>{t('weekday')}</Th>
              <Th end>{t('rate')}</Th>
              <Th end>{t('completed')}</Th>
              <Th end>{t('missed')}</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.weekday} className="border-t border-border">
                <th scope="row" className="py-1 text-start font-normal">
                  {name(r.weekday)}
                </th>
                <td className="py-1 text-end tabular-nums">{percent(r.rate)}</td>
                <td className="py-1 text-end tabular-nums">{format.number(r.completed)}</td>
                <td className="py-1 text-end tabular-nums">{format.number(r.missed)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      }
    >
      <ul className="flex flex-col gap-2" aria-label={t('title')}>
        {rows.map((r) => (
          <li
            key={r.weekday}
            className="grid grid-cols-[5.5rem_1fr_3rem] items-center gap-2 text-sm"
            data-weekday={r.weekday}
            data-rate={r.rate ?? ''}
          >
            <span className="truncate text-text-secondary">{name(r.weekday)}</span>
            <span
              className="h-2.5 overflow-hidden rounded-full bg-surface-secondary"
              aria-hidden="true"
            >
              {r.rate !== null && (
                <span
                  className="block h-full rounded-full bg-accent"
                  style={{ width: `${Math.max(2, r.rate * 100)}%` }}
                />
              )}
            </span>
            <span className="text-end text-text-primary tabular-nums">{percent(r.rate)}</span>
          </li>
        ))}
      </ul>
    </ChartFrame>
  );
}
