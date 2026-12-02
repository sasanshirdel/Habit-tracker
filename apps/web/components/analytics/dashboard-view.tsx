'use client';

import { localDateAt } from '@habit/habit-engine';
import type { CalendarSystem } from '@habit/localization';
import type { AnalyticsGranularity, AnalyticsMetricId } from '@habit/shared-types';
import { ANALYTICS_MAX_DAYS } from '@habit/shared-validation';
import { Alert, Button, EmptyState, Input, Label, Skeleton, cn } from '@habit/ui';
import { useFormatter, useLocale, useTranslations } from 'next-intl';
import { useId, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useWideLayout } from '@/components/habits/use-wide-layout';
import { QueryError } from '@/components/status/query-error';
import { usePreferences } from '@/lib/account/preferences';
import {
  emptySections,
  heatmapCounts,
  heatmapQuery,
  HEATMAP_WEEKS,
  isValidRange,
  summarize,
  summaryQuery,
  trendPoints,
  trendQuery,
  weekdayRows,
  type DashboardMode,
  type DashboardSelection,
  type DashboardSummary,
  type StreakValue,
} from '@/lib/analytics/dashboard';
import { useAnalyticsDefinitions, useAnalyticsMetrics } from '@/lib/analytics/queries';
import type { PeriodOptions } from '@/lib/habits/detail';
import type { Locale } from '@/lib/i18n/config';
import { Link } from '@/lib/i18n/navigation';
import { HeatmapChart, TrendChart, WeekdayChart, useLocalDate, usePercent } from './charts';

/**
 * The performance dashboard on `/{locale}/overview` (backlog P6-02, ADR-0056): a period selector
 * (this week, this month, or a custom range of whole weeks up to 366 days), summary tiles,
 * the completion trend (days / weeks / months), the heatmap, the weekday comparison, and goals,
 * tasks and focus. Every value is a P6-01 registry metric read from `GET /analytics/metrics`;
 * each section explains its metrics with the registry's definitions. Data loads in the browser
 * after the `AuthGate` (ADR-0020).
 */
export function DashboardView() {
  const t = useTranslations('analytics.dashboard');
  const locale = useLocale() as Locale;
  const preferences = usePreferences();
  const wide = useWideLayout();
  const [mode, setMode] = useState<DashboardMode>('week');
  const [selection, setSelection] = useState<DashboardSelection>({ mode: 'week' });
  const [granularity, setGranularity] = useState<AnalyticsGranularity>('week');

  const timeZone = preferences.data?.timezone;
  const today = useMemo(() => (timeZone ? localDateAt(new Date(), timeZone) : null), [timeZone]);
  const weeks = wide === false ? HEATMAP_WEEKS.narrow : HEATMAP_WEEKS.wide;
  const summary = useAnalyticsMetrics(today ? summaryQuery(selection, today) : null);
  const prefs = preferences.data;
  const trend = useAnalyticsMetrics(
    today && prefs
      ? trendQuery(selection, granularity, today, {
          weekStart: prefs.weekStart,
          calendar: prefs.calendar,
        })
      : null,
  );
  const heat = useAnalyticsMetrics(
    today && wide !== null ? heatmapQuery(selection, today, weeks) : null,
  );

  const pick = (next: DashboardMode) => {
    setMode(next);
    if (next !== 'custom') setSelection({ mode: next });
  };

  const data = summary.data;
  const options: PeriodOptions | null = data
    ? { weekStart: data.weekStart, calendar: data.calendar as CalendarSystem }
    : null;
  const s = data ? summarize(data) : null;
  const empty = s ? emptySections(s) : null;

  return (
    <div className="flex flex-col gap-6" data-dashboard="" data-mode={selection.mode}>
      <div className="flex flex-col gap-3">
        <div
          role="group"
          aria-label={t('period.label')}
          className="flex flex-wrap gap-1 self-start rounded-lg border border-border p-1"
        >
          {(['week', 'month', 'custom'] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mode === m}
              onClick={() => pick(m)}
              data-dashboard-mode={m}
              className={cn(
                'inline-flex min-h-11 min-w-11 items-center justify-center rounded-md px-3 text-sm outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50',
                mode === m
                  ? 'bg-accent/15 font-semibold text-text-primary'
                  : 'text-text-secondary hover:text-text-primary',
              )}
            >
              {t(`period.${m}`)}
            </button>
          ))}
        </div>
        {mode === 'custom' && (
          <CustomRange
            initial={selection.mode === 'custom' ? selection : null}
            onApply={(from, to) => setSelection({ mode: 'custom', from, to })}
          />
        )}
        {s && options && s.start && s.end && <RangeLine summary={s} calendar={options.calendar} />}
      </div>

      {summary.isError || preferences.isError ? (
        <QueryError
          error={summary.error ?? preferences.error}
          onRetry={() => void (preferences.isError ? preferences.refetch() : summary.refetch())}
        />
      ) : !s || !options || !empty || !data ? (
        <div aria-busy="true" className="flex flex-col gap-3" data-dashboard-loading="">
          <span className="sr-only">{t('loading')}</span>
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-48 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      ) : (
        <div
          className={cn('flex flex-col gap-8', summary.isPlaceholderData && 'opacity-60')}
          aria-busy={summary.isPlaceholderData}
        >
          <Section
            name="habits"
            title={t('habits.title')}
            ids={[
              'habits.completion_rate',
              'habits.consistency',
              'habits.current_streak',
              'habits.longest_streak',
              'habits.active',
              'habits.completed',
              'habits.missed',
              'habits.skipped',
              'habits.heatmap',
              'habits.weekday_completion',
            ]}
          >
            {empty.habits ? (
              <SectionEmpty name="habits" href="/habits" />
            ) : (
              <>
                <HabitTiles summary={s} />
                {trend.isError ? (
                  <QueryError error={trend.error} onRetry={() => void trend.refetch()} />
                ) : trend.data ? (
                  <TrendChart
                    points={trendPoints(trend.data)}
                    granularity={granularity}
                    onGranularity={setGranularity}
                    calendar={options.calendar}
                  />
                ) : (
                  <Skeleton className="h-56 w-full" />
                )}
                <div className="grid gap-6 lg:grid-cols-2">
                  {heat.isError ? (
                    <QueryError error={heat.error} onRetry={() => void heat.refetch()} />
                  ) : heat.data ? (
                    <HeatmapChart {...heatmapCounts(heat.data)} options={options} locale={locale} />
                  ) : (
                    <Skeleton className="h-40 w-full" />
                  )}
                  <WeekdayChart rows={weekdayRows(data)} calendar={options.calendar} />
                </div>
              </>
            )}
          </Section>
          <div className="grid gap-6 lg:grid-cols-3">
            <Section
              name="goals"
              title={t('goals.title')}
              compact
              ids={[
                'goals.active',
                'goals.completed',
                'goals.progress_average',
                'goals.on_track',
                'goals.off_track',
              ]}
            >
              {empty.goals ? (
                <SectionEmpty name="goals" href="/goals" />
              ) : (
                <GoalTiles summary={s} />
              )}
            </Section>
            <Section
              name="tasks"
              title={t('tasks.title')}
              compact
              ids={['tasks.completed', 'tasks.overdue', 'tasks.on_time_rate']}
            >
              {empty.tasks ? (
                <SectionEmpty name="tasks" href="/tasks" />
              ) : (
                <TaskTiles summary={s} />
              )}
            </Section>
            <Section
              name="focus"
              title={t('focus.title')}
              compact
              ids={['focus.time', 'focus.sessions']}
            >
              {empty.focus ? (
                <SectionEmpty name="focus" href="/focus" />
              ) : (
                <FocusTiles summary={s} />
              )}
            </Section>
          </div>
        </div>
      )}
    </div>
  );
}

function RangeLine({ summary, calendar }: { summary: DashboardSummary; calendar: CalendarSystem }) {
  const t = useTranslations('analytics.dashboard');
  const localDate = useLocalDate(calendar);
  const opts = { day: 'numeric', month: 'short', year: 'numeric' } as const;
  const range = {
    from: localDate(summary.start!, opts),
    to: localDate(summary.end!, opts),
  };
  return (
    <p className="text-sm text-text-secondary" data-dashboard-range="">
      {summary.merged ? t('period.wholeWeeks', range) : t('rangeSummary', range)}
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
  const t = useTranslations('analytics.dashboard.period');
  const id = useId();
  const [from, setFrom] = useState(initial?.from ?? '');
  const [to, setTo] = useState(initial?.to ?? '');
  const [invalid, setInvalid] = useState(false);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!isValidRange(from, to)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    onApply(from, to);
  };
  return (
    <form className="flex flex-wrap items-end gap-3" onSubmit={submit} data-dashboard-custom="">
      <div className="flex flex-col gap-1">
        <Label htmlFor={`${id}-from`}>{t('from')}</Label>
        <Input
          id={`${id}-from`}
          type="date"
          className="min-h-11"
          value={from}
          onChange={(e) => setFrom(e.target.value)}
          aria-invalid={invalid}
          data-dashboard-from=""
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
          data-dashboard-to=""
        />
      </div>
      <Button type="submit" className="min-h-11" data-dashboard-apply="">
        {t('apply')}
      </Button>
      {invalid && (
        <Alert tone="danger" className="w-full">
          {t('invalid', { max: ANALYTICS_MAX_DAYS })}
        </Alert>
      )}
    </form>
  );
}

/** A dashboard section: heading, content and the registry definitions of its metrics. */
function Section({
  name,
  title,
  ids,
  compact,
  children,
}: {
  name: string;
  title: string;
  ids: AnalyticsMetricId[];
  compact?: boolean;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      data-dashboard-section={name}
      className={cn(
        'flex min-w-0 flex-col gap-4',
        compact && 'rounded-xl border border-border bg-surface p-4',
      )}
    >
      <h2 id={id} className="text-lg font-semibold text-text-primary">
        {title}
      </h2>
      {children}
      <MetricDefinitions ids={ids} />
    </section>
  );
}

/** "How is this calculated?": each metric's name and its written definition (the registry's). */
function MetricDefinitions({ ids }: { ids: AnalyticsMetricId[] }) {
  const t = useTranslations('analytics.dashboard.definitions');
  const tAll = useTranslations();
  const locale = useLocale();
  const definitions = useAnalyticsDefinitions();
  const items = (definitions.data?.metrics ?? []).filter((m) => ids.includes(m.id));
  return (
    <details className="text-sm" data-dashboard-definitions="">
      <summary className="flex min-h-11 cursor-pointer items-center text-sm text-text-secondary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50">
        {t('summary')}
      </summary>
      {definitions.isError ? (
        <p className="text-text-secondary">{t('unavailable')}</p>
      ) : (
        <div className="mt-2 flex flex-col gap-3">
          {locale !== 'en' && <p className="text-xs text-text-secondary">{t('englishNote')}</p>}
          <dl className="flex flex-col gap-3">
            {items.map((m) => (
              <div key={m.id} data-definition={m.id}>
                <dt className="font-medium text-text-primary">
                  {tAll(m.labelKey as Parameters<typeof tAll>[0])}
                </dt>
                <dd lang="en" dir="ltr" className="text-text-secondary">
                  {m.definition}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      )}
    </details>
  );
}

function SectionEmpty({
  name,
  href,
}: {
  name: 'habits' | 'goals' | 'tasks' | 'focus';
  href: string;
}) {
  const t = useTranslations(`analytics.dashboard.${name}`);
  return (
    <EmptyState
      headingLevel={3}
      title={t('emptyTitle')}
      description={t('emptyBody')}
      data-dashboard-empty={name}
      action={
        <Button asChild variant="outline" className="min-h-11">
          <Link href={href}>{t('emptyAction')}</Link>
        </Button>
      }
    />
  );
}

function Tile({
  metric,
  label,
  value,
  detail,
  raw,
}: {
  metric: string;
  label: string;
  value: string;
  detail?: string;
  raw: number | string | null;
}) {
  return (
    <div
      className="flex min-w-0 flex-col gap-1 rounded-xl border border-border bg-surface p-3"
      data-metric={metric}
      data-value={raw ?? ''}
    >
      <dt className="text-xs text-text-secondary">{label}</dt>
      <dd className="text-xl font-semibold text-text-primary tabular-nums">{value}</dd>
      {detail && <dd className="text-xs text-text-secondary">{detail}</dd>}
    </div>
  );
}

function useStreak() {
  const t = useTranslations('analytics.dashboard.habits');
  return (streak: StreakValue) => {
    if (streak.day === null && streak.period === null) return { value: '—', detail: undefined };
    if (streak.day !== null) {
      return {
        value: t('streakDays', { count: streak.day }),
        detail: streak.period !== null ? t('streakPeriods', { count: streak.period }) : undefined,
      };
    }
    return { value: t('streakPeriods', { count: streak.period! }), detail: undefined };
  };
}

function HabitTiles({ summary }: { summary: DashboardSummary }) {
  const t = useTranslations('analytics.metrics.habits');
  const tH = useTranslations('analytics.dashboard.habits');
  const format = useFormatter();
  const percent = usePercent();
  const streak = useStreak();
  const h = summary.habits;
  const current = streak(h.currentStreak);
  const longest = streak(h.longestStreak);
  return (
    <dl
      className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5"
      data-dashboard-tiles="habits"
    >
      <Tile
        metric="habits.completion_rate"
        label={t('completionRate')}
        value={percent(h.completionRate)}
        detail={tH('occurrences', {
          completed: format.number(h.completed),
          missed: format.number(h.missed),
          skipped: format.number(h.skipped),
        })}
        raw={h.completionRate}
      />
      <Tile
        metric="habits.consistency"
        label={t('consistency')}
        value={percent(h.consistency)}
        detail={summary.merged ? tH('consistencyRange') : undefined}
        raw={h.consistency}
      />
      <Tile
        metric="habits.current_streak"
        label={t('currentStreak')}
        value={current.value}
        detail={current.detail}
        raw={h.currentStreak.day ?? h.currentStreak.period}
      />
      <Tile
        metric="habits.longest_streak"
        label={t('longestStreak')}
        value={longest.value}
        detail={longest.detail}
        raw={h.longestStreak.day ?? h.longestStreak.period}
      />
      <Tile
        metric="habits.active"
        label={t('active')}
        value={format.number(h.active)}
        raw={h.active}
      />
    </dl>
  );
}

function GoalTiles({ summary }: { summary: DashboardSummary }) {
  const t = useTranslations('analytics.metrics.goals');
  const format = useFormatter();
  const percent = usePercent();
  const g = summary.goals;
  return (
    <dl className="grid grid-cols-2 gap-3" data-dashboard-tiles="goals">
      <Tile
        metric="goals.active"
        label={t('active')}
        value={format.number(g.active)}
        raw={g.active}
      />
      <Tile
        metric="goals.completed"
        label={t('completed')}
        value={format.number(g.completed)}
        raw={g.completed}
      />
      <Tile
        metric="goals.progress_average"
        label={t('progressAverage')}
        value={percent(g.progressAverage)}
        raw={g.progressAverage}
      />
      <Tile
        metric="goals.on_track"
        label={t('onTrack')}
        value={format.number(g.onTrack)}
        raw={g.onTrack}
      />
      <Tile
        metric="goals.off_track"
        label={t('offTrack')}
        value={format.number(g.offTrack)}
        raw={g.offTrack}
      />
    </dl>
  );
}

function TaskTiles({ summary }: { summary: DashboardSummary }) {
  const t = useTranslations('analytics.metrics.tasks');
  const tT = useTranslations('analytics.dashboard.tasks');
  const format = useFormatter();
  const percent = usePercent();
  const k = summary.tasks;
  return (
    <dl className="grid grid-cols-2 gap-3" data-dashboard-tiles="tasks">
      <Tile
        metric="tasks.completed"
        label={t('completed')}
        value={format.number(k.completed)}
        raw={k.completed}
      />
      <Tile
        metric="tasks.overdue"
        label={t('overdue')}
        value={format.number(k.overdue)}
        raw={k.overdue}
      />
      <Tile
        metric="tasks.on_time_rate"
        label={t('onTimeRate')}
        value={percent(k.onTimeRate)}
        detail={summary.merged ? tT('onTimeRange') : undefined}
        raw={k.onTimeRate}
      />
    </dl>
  );
}

function FocusTiles({ summary }: { summary: DashboardSummary }) {
  const t = useTranslations('analytics.metrics.focus');
  const tF = useTranslations('analytics.dashboard.focus');
  const format = useFormatter();
  const f = summary.focus;
  const minutes = Math.floor(f.seconds / 60);
  const duration =
    minutes >= 60
      ? tF('duration', {
          hours: format.number(Math.floor(minutes / 60)),
          minutes: format.number(minutes % 60),
        })
      : tF('durationMinutes', { minutes: format.number(minutes) });
  return (
    <dl className="grid grid-cols-2 gap-3" data-dashboard-tiles="focus">
      <Tile metric="focus.time" label={t('time')} value={duration} raw={f.seconds} />
      <Tile
        metric="focus.sessions"
        label={t('sessions')}
        value={format.number(f.sessions)}
        raw={f.sessions}
      />
    </dl>
  );
}
