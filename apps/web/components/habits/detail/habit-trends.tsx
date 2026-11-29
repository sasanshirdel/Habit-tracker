'use client';

import type { HabitConsistencyBucket } from '@habit/shared-types';
import type { CalendarSystem } from '@habit/localization';
import { getIntlCalendar, getIntlLocale } from '@habit/localization';
import { useFormatter, useTranslations } from 'next-intl';
import { useId } from 'react';
import type { Locale } from '@/lib/i18n/config';

/** How many of the most recent buckets each chart shows. */
const SHOWN = 12;

function bucketLabel(
  bucket: HabitConsistencyBucket,
  kind: 'weekly' | 'monthly',
  locale: Locale,
  calendar: CalendarSystem,
): string {
  const fmt = new Intl.DateTimeFormat(getIntlLocale(locale), {
    calendar: getIntlCalendar(calendar),
    timeZone: 'UTC',
    ...(kind === 'monthly' ? { month: 'short' } : { day: 'numeric', month: 'numeric' }),
  });
  return fmt.format(new Date(`${bucket.start}T12:00:00Z`));
}

function bucketRange(bucket: HabitConsistencyBucket, locale: Locale, calendar: CalendarSystem) {
  return new Intl.DateTimeFormat(getIntlLocale(locale), {
    calendar: getIntlCalendar(calendar),
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).formatRange(new Date(`${bucket.start}T12:00:00Z`), new Date(`${bucket.end}T12:00:00Z`));
}

/**
 * Weekly or monthly consistency (backlog P3-09) from the metrics series (ADR-0034): a plain SVG
 * bar chart — no chart dependency — of the completion rate per calendar week (user's week start)
 * or month (user's calendar), time running in the reading direction (mirrored in RTL), plus the
 * same numbers as a data table for screen readers and anyone who prefers text.
 */
export function TrendChart({
  kind,
  buckets,
  locale,
  calendar,
}: {
  kind: 'weekly' | 'monthly';
  buckets: readonly HabitConsistencyBucket[];
  locale: Locale;
  calendar: CalendarSystem;
}) {
  const t = useTranslations('habits.detail.trends');
  const format = useFormatter();
  const id = useId();
  const shown = buckets.slice(-SHOWN);
  const rtl = locale === 'fa';
  const drawn = rtl ? [...shown].reverse() : shown;
  const title = t(kind);
  const judged = shown.filter((b) => b.rate !== null);
  const average =
    judged.length === 0 ? null : judged.reduce((sum, b) => sum + (b.rate ?? 0), 0) / judged.length;

  const W = 360;
  const H = 140;
  const top = 8;
  const bottom = 22;
  const plot = H - top - bottom;
  const slot = W / Math.max(drawn.length, 1);
  const bar = Math.min(18, slot * 0.6);

  return (
    <figure className="flex flex-col gap-2" data-trend={kind}>
      <figcaption className="flex items-baseline justify-between gap-2">
        <span className="text-sm font-medium text-text-primary" id={`${id}-title`}>
          {title}
        </span>
        <span className="text-xs text-text-secondary">
          {average === null
            ? t('noData')
            : t('average', { rate: format.number(average, 'percent') })}
        </span>
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full text-text-secondary"
        role="img"
        aria-labelledby={`${id}-title ${id}-desc`}
      >
        <desc id={`${id}-desc`}>{t('chartHint')}</desc>
        {[0, 0.5, 1].map((g) => (
          <line
            key={g}
            x1={0}
            x2={W}
            y1={top + plot * (1 - g)}
            y2={top + plot * (1 - g)}
            className="stroke-border"
            strokeDasharray={g === 0 ? undefined : '3 3'}
            strokeWidth={1}
          />
        ))}
        {drawn.map((b, i) => {
          const x = slot * i + (slot - bar) / 2;
          const h = b.rate === null ? 0 : Math.max(2, plot * b.rate);
          // Every other label, always the most recent one.
          const age = rtl ? i : drawn.length - 1 - i;
          const showLabel = drawn.length <= 6 || age % 2 === 0;
          return (
            <g key={b.start} data-bucket={b.start}>
              {b.rate === null ? (
                <line
                  x1={x}
                  x2={x + bar}
                  y1={top + plot - 1}
                  y2={top + plot - 1}
                  className="stroke-text-secondary"
                  strokeWidth={2}
                />
              ) : (
                <rect
                  x={x}
                  y={top + plot - h}
                  width={bar}
                  height={h}
                  rx={2}
                  className={b.partial ? 'fill-accent/50' : 'fill-accent'}
                />
              )}
              {showLabel ? (
                <text
                  x={x + bar / 2}
                  y={H - 6}
                  textAnchor="middle"
                  className="fill-text-secondary text-[10px]"
                >
                  {bucketLabel(b, kind, locale, calendar)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      <details className="text-sm">
        <summary className="cursor-pointer text-xs text-text-secondary">{t('showTable')}</summary>
        <table className="mt-2 w-full text-start text-xs">
          <caption className="sr-only">{t('tableCaption', { title })}</caption>
          <thead>
            <tr className="text-text-secondary">
              <th scope="col" className="py-1 text-start font-medium">
                {t('period')}
              </th>
              <th scope="col" className="py-1 text-end font-medium">
                {t('completed')}
              </th>
              <th scope="col" className="py-1 text-end font-medium">
                {t('rate')}
              </th>
            </tr>
          </thead>
          <tbody>
            {[...shown].reverse().map((b) => (
              <tr key={b.start} className="border-t border-border">
                <th scope="row" className="py-1 text-start font-normal">
                  {bucketRange(b, locale, calendar)}
                  {b.partial ? ` ${t('partial')}` : ''}
                </th>
                <td className="py-1 text-end tabular-nums">
                  {t('ofJudged', {
                    completed: format.number(b.completed),
                    judged: format.number(b.completed + b.missed),
                  })}
                </td>
                <td className="py-1 text-end tabular-nums">
                  {b.rate === null ? '—' : format.number(b.rate, 'percent')}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
