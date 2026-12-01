'use client';

import type { FocusAnalyticsLinkTotals, FocusAnalyticsReport } from '@habit/shared-types';
import { FOCUS_ANALYTICS_MAX_DAYS } from '@habit/shared-validation';
import { Alert, Button, EmptyState, Input, Label, Skeleton, cn } from '@habit/ui';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useState, type FormEvent } from 'react';
import { QueryError } from '@/components/status/query-error';
import { useDateDisplay } from '@/lib/account/preferences';
import { useFocusAnalytics, type FocusAnalyticsSelection } from '@/lib/focus/queries';
import { Link } from '@/lib/i18n/navigation';

const PRESETS = ['7d', '30d', '90d'] as const;
type RangeChoice = (typeof PRESETS)[number] | 'custom';
/** Longer ranges chart weeks instead of days (a bar per day would be under a pixel wide). */
const DAILY_CHART_MAX_DAYS = 92;
const DAY_MS = 86_400_000;

/** The parts of a local date to show. */
interface DateParts {
  weekday?: 'short' | 'long';
  day?: 'numeric';
  month?: 'numeric' | 'short' | 'long';
  year?: 'numeric';
}

const minutesOf = (seconds: number) => Math.round(seconds / 60);

function useDuration() {
  const t = useTranslations('focus.analytics');
  return (seconds: number) => {
    const total = minutesOf(seconds);
    if (total === 0 && seconds > 0) return t('underMinute');
    return total >= 60
      ? t('duration', { hours: Math.floor(total / 60), minutes: total % 60 })
      : t('durationMinutes', { minutes: total });
  };
}

/** Formats a local date (`YYYY-MM-DD`) in the user's calendar without shifting its day. */
function useLocalDate() {
  const format = useFormatter();
  const display = useDateDisplay();
  return (date: string, options: DateParts) =>
    format.dateTime(new Date(`${date}T12:00:00Z`), {
      ...options,
      calendar: display.calendar,
      timeZone: 'UTC',
    });
}

function customDays(from: string, to: string): number {
  return Math.round((Date.parse(to) - Date.parse(from)) / DAY_MS) + 1;
}

/**
 * Focus analytics (backlog P5-02, ADR-0050) on `/{locale}/focus?view=analytics`: a range
 * switcher, KPI tiles, focus per day (per week for long ranges) against the daily target, the
 * hour-of-day distribution and the top linked tasks and goals. Every number comes from
 * `GET /focus/analytics`; every chart has a data table and a text summary. Plain SVG, no chart
 * dependency (as the habit trends, ADR-0037); time runs in the reading direction (mirrored in RTL).
 */
export function FocusAnalyticsView() {
  const t = useTranslations('focus.analytics');
  const [choice, setChoice] = useState<RangeChoice>('7d');
  const [selection, setSelection] = useState<FocusAnalyticsSelection>({ range: '7d' });
  const query = useFocusAnalytics(selection);
  const report = query.data;

  const pick = (next: RangeChoice) => {
    setChoice(next);
    if (next !== 'custom') setSelection({ range: next });
  };

  return (
    <section
      className="flex flex-col gap-6"
      aria-labelledby="focus-analytics-heading"
      data-focus-analytics=""
      data-range={selection.range}
    >
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="focus-analytics-heading" className="text-lg font-semibold text-text-primary">
            {t('heading')}
          </h2>
          {report && <RangeSummary report={report} />}
        </div>
        <div
          role="group"
          aria-label={t('range.label')}
          className="flex flex-wrap gap-1 self-start rounded-lg border border-border p-1"
          data-analytics-ranges=""
        >
          {[...PRESETS, 'custom' as const].map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={choice === r}
              onClick={() => pick(r)}
              className={cn(
                'inline-flex min-h-11 min-w-11 items-center justify-center rounded-md px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50',
                choice === r
                  ? 'bg-accent/15 font-semibold text-text-primary'
                  : 'text-text-secondary hover:text-text-primary',
              )}
              data-analytics-range={r}
            >
              {t(`range.${r}`)}
            </button>
          ))}
        </div>
        {choice === 'custom' && (
          <CustomRange
            initial={report ? { from: report.from, to: report.to } : null}
            onApply={(from, to) => setSelection({ range: 'custom', from, to })}
          />
        )}
      </div>
      {query.isError ? (
        <QueryError error={query.error} onRetry={() => void query.refetch()} />
      ) : !report ? (
        <div aria-busy="true" className="flex flex-col gap-3">
          <span className="sr-only">{t('loading')}</span>
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      ) : report.focusSeconds === 0 && report.startedBlocks === 0 ? (
        <EmptyState
          headingLevel={3}
          title={t('empty.title')}
          description={t('empty.body')}
          data-analytics-empty=""
          action={
            <Button asChild variant="outline" className="min-h-11">
              <Link href="/focus">{t('empty.action')}</Link>
            </Button>
          }
        />
      ) : (
        <div
          className={cn('flex flex-col gap-6', query.isPlaceholderData && 'opacity-60')}
          aria-busy={query.isPlaceholderData}
        >
          <KpiTiles report={report} />
          <div className="grid gap-6 lg:grid-cols-2">
            <FocusPerDayChart report={report} />
            <HourChart hours={report.hours} />
          </div>
          <div className="grid gap-6 md:grid-cols-2">
            <TopList kind="tasks" items={report.topTasks} />
            <TopList kind="goals" items={report.topGoals} />
          </div>
        </div>
      )}
    </section>
  );
}

function RangeSummary({ report }: { report: FocusAnalyticsReport }) {
  const t = useTranslations('focus.analytics');
  const localDate = useLocalDate();
  const opts: DateParts = { day: 'numeric', month: 'short', year: 'numeric' };
  return (
    <p className="text-sm text-text-secondary" data-analytics-dates="">
      {t('rangeSummary', { from: localDate(report.from, opts), to: localDate(report.to, opts) })}
    </p>
  );
}

function CustomRange({
  initial,
  onApply,
}: {
  initial: { from: string; to: string } | null;
  onApply: (from: string, to: string) => void;
}) {
  const t = useTranslations('focus.analytics.range');
  const id = useId();
  const [from, setFrom] = useState(initial?.from ?? '');
  const [to, setTo] = useState(initial?.to ?? '');
  const [invalid, setInvalid] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const days = from && to ? customDays(from, to) : 0;
    if (!Number.isFinite(days) || days < 1 || days > FOCUS_ANALYTICS_MAX_DAYS) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    onApply(from, to);
  };
  return (
    <form className="flex flex-wrap items-end gap-3" onSubmit={submit} data-analytics-custom="">
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${id}-from`}>{t('from')}</Label>
        <Input
          id={`${id}-from`}
          type="date"
          className="min-h-11"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          aria-invalid={invalid}
          data-analytics-from=""
        />
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${id}-to`}>{t('to')}</Label>
        <Input
          id={`${id}-to`}
          type="date"
          className="min-h-11"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          aria-invalid={invalid}
          data-analytics-to=""
        />
      </div>
      <Button type="submit" className="min-h-11" data-analytics-apply="">
        {t('apply')}
      </Button>
      {invalid && (
        <Alert tone="danger" className="w-full">
          {t('invalid', { max: FOCUS_ANALYTICS_MAX_DAYS })}
        </Alert>
      )}
    </form>
  );
}

function Tile({
  name,
  label,
  value,
  detail,
  raw,
}: {
  name: string;
  label: string;
  value: string;
  detail?: string;
  raw: number | null;
}) {
  return (
    <div
      className="flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-surface p-3"
      data-kpi={name}
      data-value={raw ?? ''}
    >
      <dt className="text-xs text-text-secondary">{label}</dt>
      <dd className="text-xl font-semibold text-text-primary tabular-nums">{value}</dd>
      {detail && <dd className="text-xs text-text-secondary">{detail}</dd>}
    </div>
  );
}

function KpiTiles({ report }: { report: FocusAnalyticsReport }) {
  const t = useTranslations('focus.analytics');
  const format = useFormatter();
  const duration = useDuration();
  const localDate = useLocalDate();
  const target = report.target;
  const percent = (value: number | null) =>
    value === null ? '—' : format.number(value / 100, { style: 'percent' });
  return (
    <dl className="grid grid-cols-2 gap-3 md:grid-cols-4" data-analytics-kpis="">
      <Tile
        name="focus"
        label={t('kpi.focus')}
        value={duration(report.focusSeconds)}
        detail={t('kpi.dailyAverage', { duration: duration(report.dailyAverageSeconds) })}
        raw={report.focusSeconds}
      />
      <Tile
        name="blocks"
        label={t('kpi.blocks')}
        value={format.number(report.completedBlocks)}
        detail={t('kpi.abandoned', { count: report.abandonedBlocks })}
        raw={report.completedBlocks}
      />
      <Tile
        name="average"
        label={t('kpi.average')}
        value={report.averageBlockSeconds === null ? '—' : duration(report.averageBlockSeconds)}
        raw={report.averageBlockSeconds}
      />
      <Tile
        name="completion"
        label={t('kpi.completion')}
        value={percent(report.completionPercent)}
        detail={t('kpi.completionDetail', {
          completed: report.completedBlocks,
          started: report.startedBlocks,
        })}
        raw={report.completionPercent}
      />
      <Tile
        name="planned"
        label={t('kpi.planned')}
        value={t('durationMinutes', { minutes: minutesOf(report.completedSeconds) })}
        detail={t('kpi.plannedDetail', { planned: minutesOf(report.plannedSeconds) })}
        raw={report.completedSeconds}
      />
      <Tile
        name="target"
        label={t('kpi.target')}
        value={
          target.dailyTargetMinutes > 0
            ? t('kpi.targetValue', { met: target.daysMet, days: report.dayCount })
            : '—'
        }
        detail={
          target.dailyTargetMinutes > 0
            ? t('kpi.streak', { current: target.currentStreak, longest: target.longestStreak })
            : t('kpi.noTarget')
        }
        raw={target.daysMet}
      />
      <Tile
        name="trend"
        label={t('kpi.trend')}
        value={
          report.trendPercent === null
            ? '—'
            : format.number(report.trendPercent / 100, {
                style: 'percent',
                signDisplay: 'exceptZero',
              })
        }
        detail={
          report.trendPercent === null
            ? t('kpi.trendNone')
            : t('kpi.trendDetail', {
                days: report.dayCount,
                duration: duration(report.previous.focusSeconds),
              })
        }
        raw={report.trendPercent}
      />
      <Tile
        name="best"
        label={t('kpi.best')}
        value={
          report.bestDay ? localDate(report.bestDay.date, { day: 'numeric', month: 'short' }) : '—'
        }
        detail={report.bestDay ? duration(report.bestDay.focusSeconds) : undefined}
        raw={report.bestDay?.focusSeconds ?? null}
      />
    </dl>
  );
}

interface Bar {
  key: string;
  label: string;
  long: string;
  seconds: number;
  blocks: number;
  metTarget: boolean | null;
}

/** Focus per day (or per week for long ranges) with the daily target as a dashed line. */
function FocusPerDayChart({ report }: { report: FocusAnalyticsReport }) {
  const t = useTranslations('focus.analytics.daily');
  const tA = useTranslations('focus.analytics');
  const format = useFormatter();
  const locale = useLocale();
  const duration = useDuration();
  const localDate = useLocalDate();
  const id = useId();
  const weekly = report.dayCount > DAILY_CHART_MAX_DAYS;
  const bars: Bar[] = weekly
    ? report.weeks.map((w) => ({
        key: w.start,
        label: localDate(w.start, { day: 'numeric', month: 'numeric' }),
        long: tA('rangeSummary', {
          from: localDate(w.start, { day: 'numeric', month: 'short' }),
          to: localDate(w.end, { day: 'numeric', month: 'short', year: 'numeric' }),
        }),
        seconds: w.focusSeconds,
        blocks: w.completedBlocks,
        metTarget: null,
      }))
    : report.days.map((d) => ({
        key: d.date,
        label:
          report.dayCount <= 7
            ? localDate(d.date, { weekday: 'short' })
            : localDate(d.date, { day: 'numeric' }),
        long: localDate(d.date, { weekday: 'short', day: 'numeric', month: 'short' }),
        seconds: d.focusSeconds,
        blocks: d.completedBlocks,
        metTarget: report.target.dailyTargetMinutes > 0 ? d.metTarget : null,
      }));
  const rtl = locale === 'fa';
  const drawn = rtl ? [...bars].reverse() : bars;
  const targetMinutes = weekly ? 0 : report.target.dailyTargetMinutes;
  const maxMinutes = Math.max(1, targetMinutes, ...bars.map((b) => b.seconds / 60));
  const title = weekly ? t('weeklyTitle') : t('title');

  const W = 360;
  const H = 160;
  const top = 10;
  const bottom = 22;
  const plot = H - top - bottom;
  const slot = W / Math.max(drawn.length, 1);
  const bar = Math.max(1, Math.min(24, slot * 0.7));
  const labelEvery = Math.max(1, Math.ceil(drawn.length / 8));
  const y = (minutes: number) => top + plot * (1 - minutes / maxMinutes);

  return (
    <figure className="flex flex-col gap-2" data-analytics-chart="daily">
      <figcaption className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-sm font-medium text-text-primary" id={`${id}-title`}>
          {title}
        </span>
        {targetMinutes > 0 && (
          <span className="text-xs text-text-secondary">
            {t('targetLegend', { target: targetMinutes })}
          </span>
        )}
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full text-text-secondary"
        role="img"
        aria-labelledby={`${id}-title ${id}-desc`}
      >
        <desc id={`${id}-desc`}>
          {t('summary', {
            count: bars.length,
            duration: duration(report.focusSeconds),
            best: report.bestDay
              ? localDate(report.bestDay.date, { day: 'numeric', month: 'long' })
              : '—',
          })}
        </desc>
        <line
          x1={0}
          x2={W}
          y1={top + plot}
          y2={top + plot}
          className="stroke-border"
          strokeWidth={1}
        />
        {drawn.map((b, i) => {
          const minutes = b.seconds / 60;
          const h = minutes > 0 ? Math.max(2, plot * (minutes / maxMinutes)) : 0;
          const x = slot * i + (slot - bar) / 2;
          const age = rtl ? i : drawn.length - 1 - i;
          return (
            <g key={b.key} data-bar={b.key} data-seconds={b.seconds}>
              {h > 0 && (
                <rect
                  x={x}
                  y={top + plot - h}
                  width={bar}
                  height={h}
                  rx={Math.min(2, bar / 2)}
                  className={b.metTarget ? 'fill-accent' : 'fill-accent/60'}
                />
              )}
              {age % labelEvery === 0 && (
                <text
                  x={x + bar / 2}
                  y={H - 6}
                  textAnchor="middle"
                  className="fill-text-secondary text-[10px]"
                >
                  {b.label}
                </text>
              )}
            </g>
          );
        })}
        {targetMinutes > 0 && (
          <line
            x1={0}
            x2={W}
            y1={y(targetMinutes)}
            y2={y(targetMinutes)}
            className="stroke-text-secondary"
            strokeDasharray="4 3"
            strokeWidth={1.5}
            data-target-line=""
          />
        )}
      </svg>
      <details className="text-sm">
        <summary className="flex min-h-11 cursor-pointer items-center text-xs text-text-secondary">
          {tA('showTable')}
        </summary>
        <table className="mt-2 w-full text-start text-xs" data-analytics-table="daily">
          <caption className="sr-only">{tA('tableCaption', { title })}</caption>
          <thead>
            <tr className="text-text-secondary">
              <th scope="col" className="py-1 text-start font-medium">
                {weekly ? t('week') : t('day')}
              </th>
              <th scope="col" className="py-1 text-end font-medium">
                {t('focus')}
              </th>
              <th scope="col" className="py-1 text-end font-medium">
                {t('blocks')}
              </th>
              {!weekly && report.target.dailyTargetMinutes > 0 && (
                <th scope="col" className="py-1 text-end font-medium">
                  {t('onTarget')}
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {bars.map((b) => (
              <tr key={b.key} className="border-t border-border">
                <th scope="row" className="py-1 text-start font-normal">
                  {b.long}
                </th>
                <td className="py-1 text-end tabular-nums">{duration(b.seconds)}</td>
                <td className="py-1 text-end tabular-nums">{format.number(b.blocks)}</td>
                {b.metTarget !== null && (
                  <td className="py-1 text-end">{b.metTarget ? t('yes') : t('no')}</td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

/** Focus by local hour of day (0–23), mirrored in RTL. */
function HourChart({ hours }: { hours: readonly number[] }) {
  const t = useTranslations('focus.analytics.hours');
  const tA = useTranslations('focus.analytics');
  const format = useFormatter();
  const locale = useLocale();
  const duration = useDuration();
  const id = useId();
  const rtl = locale === 'fa';
  const indexed = hours.map((seconds, hour) => ({ hour, seconds }));
  const drawn = rtl ? [...indexed].reverse() : indexed;
  const max = Math.max(1, ...hours);
  const peak = indexed.reduce((best, h) => (h.seconds > best.seconds ? h : best), indexed[0]!);
  const hourLabel = (hour: number) => format.number(hour, { minimumIntegerDigits: 2 });
  const span = (hour: number) => `${hourLabel(hour)}–${hourLabel((hour + 1) % 24)}`;

  const W = 360;
  const H = 120;
  const top = 8;
  const bottom = 20;
  const plot = H - top - bottom;
  const slot = W / 24;
  const bar = slot * 0.7;

  return (
    <figure className="flex flex-col gap-2" data-analytics-chart="hours">
      <figcaption className="text-sm font-medium text-text-primary" id={`${id}-title`}>
        {t('title')}
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full"
        role="img"
        aria-labelledby={`${id}-title ${id}-desc`}
      >
        <desc id={`${id}-desc`}>
          {peak.seconds > 0 ? t('summary', { hour: span(peak.hour) }) : t('none')}
        </desc>
        <line
          x1={0}
          x2={W}
          y1={top + plot}
          y2={top + plot}
          className="stroke-border"
          strokeWidth={1}
        />
        {drawn.map(({ hour, seconds }, i) => {
          const h = seconds > 0 ? Math.max(2, plot * (seconds / max)) : 0;
          const x = slot * i + (slot - bar) / 2;
          return (
            <g key={hour} data-hour={hour} data-seconds={seconds}>
              {h > 0 && (
                <rect
                  x={x}
                  y={top + plot - h}
                  width={bar}
                  height={h}
                  rx={1.5}
                  className="fill-accent"
                />
              )}
              {hour % 6 === 0 && (
                <text
                  x={x + bar / 2}
                  y={H - 5}
                  textAnchor="middle"
                  className="fill-text-secondary text-[10px]"
                >
                  {hourLabel(hour)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <details className="text-sm">
        <summary className="flex min-h-11 cursor-pointer items-center text-xs text-text-secondary">
          {tA('showTable')}
        </summary>
        <table className="mt-2 w-full text-start text-xs" data-analytics-table="hours">
          <caption className="sr-only">{tA('tableCaption', { title: t('title') })}</caption>
          <thead>
            <tr className="text-text-secondary">
              <th scope="col" className="py-1 text-start font-medium">
                {t('hour')}
              </th>
              <th scope="col" className="py-1 text-end font-medium">
                {t('focus')}
              </th>
            </tr>
          </thead>
          <tbody>
            {indexed
              .filter((h) => h.seconds > 0)
              .map(({ hour, seconds }) => (
                <tr key={hour} className="border-t border-border">
                  <th scope="row" className="py-1 text-start font-normal tabular-nums">
                    {span(hour)}
                  </th>
                  <td className="py-1 text-end tabular-nums">{duration(seconds)}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

function TopList({
  kind,
  items,
}: {
  kind: 'tasks' | 'goals';
  items: readonly FocusAnalyticsLinkTotals[];
}) {
  const t = useTranslations('focus.analytics.top');
  const duration = useDuration();
  const id = useId();
  const max = Math.max(1, ...items.map((i) => i.focusSeconds));
  return (
    <section className="flex flex-col gap-2" aria-labelledby={id} data-analytics-top={kind}>
      <h3 id={id} className="text-sm font-medium text-text-primary">
        {t(kind)}
      </h3>
      {items.length === 0 ? (
        <p className="text-sm text-text-secondary">{t('none')}</p>
      ) : (
        <ol className="flex flex-col gap-2">
          {items.map((item) => (
            <li key={item.id} className="flex flex-col gap-1" data-top-item={item.id}>
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span dir="auto" className="min-w-0 truncate text-text-primary">
                  {item.title ?? t('untitled')}
                </span>
                <span className="shrink-0 text-text-secondary tabular-nums">
                  {t('detail', {
                    duration: duration(item.focusSeconds),
                    count: item.completedBlocks,
                  })}
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-secondary">
                <div
                  className="h-full rounded-full bg-accent"
                  style={{ width: `${Math.round((item.focusSeconds / max) * 100)}%` }}
                />
              </div>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
