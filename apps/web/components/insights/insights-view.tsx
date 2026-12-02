'use client';

import { metricLabelKey } from '@habit/habit-engine';
import type { CalendarSystem } from '@habit/localization';
import type { Insight, InsightEvidenceSide } from '@habit/shared-types';
import { Button, EmptyState, Skeleton, cn } from '@habit/ui';
import { ChartLineIcon } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useId, type ReactNode } from 'react';
import { useLocalDate } from '@/components/analytics/charts';
import { QueryError } from '@/components/status/query-error';
import { actionHref, evidenceRows, useInsights, weekdayOf } from '@/lib/insights/insights';
import { Link } from '@/lib/i18n/navigation';

/**
 * The insights page body on `/{locale}/insights` (backlog P6-03, ADR-0057): one card per insight
 * from `GET /insights` — what was observed, a confidence badge (in words, never colour alone),
 * the suggested action with its link, the success measure, and "Why am I seeing this?" with the
 * numbers, sample sizes and ranges (dates in the account's calendar). Every sentence is a message
 * key with numeric parameters; the habit's name is only the card's title.
 */
export function InsightsView() {
  const t = useTranslations('insights');
  const query = useInsights();

  if (query.isError) {
    return <QueryError error={query.error} onRetry={() => void query.refetch()} />;
  }
  if (!query.data) {
    return (
      <div aria-busy="true" className="flex flex-col gap-4" data-insights-loading="">
        <p className="sr-only" role="status">
          {t('loading')}
        </p>
        {[0, 1].map((n) => (
          <Skeleton key={n} className="h-44 w-full rounded-lg" />
        ))}
      </div>
    );
  }
  const { insights, calendar } = query.data;
  if (insights.length === 0) {
    return (
      <EmptyState
        data-insights-empty=""
        icon={<ChartLineIcon />}
        title={t('emptyTitle')}
        description={t('emptyBody')}
        action={
          <Button asChild variant="outline" className="min-h-11">
            <Link href="/habits">{t('emptyAction')}</Link>
          </Button>
        }
      />
    );
  }
  return (
    <div className="flex flex-col gap-4" data-insights="">
      <div className="flex flex-col gap-1">
        <p className="text-sm font-medium text-text-primary" role="status">
          {t('count', { count: insights.length })}
        </p>
        <p className="text-sm text-text-secondary">{t('note')}</p>
      </div>
      <ul className="grid gap-4 lg:grid-cols-2">
        {insights.map((insight) => (
          <li key={insight.id} className="min-w-0">
            <InsightCard insight={insight} calendar={calendar} />
          </li>
        ))}
      </ul>
    </div>
  );
}

type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;
type EvidenceKey =
  | 'completed'
  | 'missed'
  | 'judged'
  | 'share'
  | 'overdue'
  | 'dueSoon'
  | 'open'
  | 'horizonDays'
  | 'weeks'
  | 'perWeek'
  | 'weekday';

const BADGE: Record<Insight['confidence'], string> = {
  high: 'border-accent bg-accent/15 text-text-primary',
  medium: 'border-border-strong bg-surface-secondary text-text-primary',
  low: 'border-dashed border-border-strong text-text-secondary',
};

/**
 * One insight card. The recommendation lifecycle (P6-04, ADR-0058) adds a `status` line above the
 * footer and its `actions` beside the insight's own link.
 */
export function InsightCard({
  insight,
  calendar,
  status,
  actions,
}: {
  insight: Insight;
  calendar: CalendarSystem;
  status?: ReactNode;
  actions?: ReactNode;
}) {
  const t = useTranslations('insights');
  const titleId = useId();
  const w = weekdayOf(insight);
  const values = {
    ...insight.description.params,
    day: w === null ? '' : t(`weekdays.w${w as Weekday}`),
  };
  const heading =
    insight.subject.kind === 'habit'
      ? (insight.subject.name ?? t(`types.${insight.type}.title`))
      : t(`subject.${insight.subject.kind}`);
  return (
    <article
      aria-labelledby={titleId}
      data-insight={insight.type}
      data-insight-id={insight.id}
      data-confidence={insight.confidence}
      className="flex h-full flex-col gap-3 rounded-lg border border-border bg-surface p-4"
    >
      <header className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h2 id={titleId} className="text-lg font-semibold break-words text-text-primary">
            {heading}
          </h2>
          <p className="text-sm text-text-secondary">{t(`types.${insight.type}.title`)}</p>
        </div>
        <span
          className={cn(
            'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium',
            BADGE[insight.confidence],
          )}
          data-insight-confidence=""
        >
          {t(`confidence.${insight.confidence}`)}
        </span>
      </header>
      <p className="text-text-primary" data-insight-description="">
        {t(`types.${insight.type}.description`, values)}
      </p>
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold text-text-primary">{t('actionLabel')}</h3>
        <p className="text-sm text-text-secondary">
          {t(`types.${insight.type}.action`, { ...insight.action.params, day: values.day })}
        </p>
      </div>
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold text-text-primary">{t('successLabel')}</h3>
        <p className="text-sm text-text-secondary" data-insight-success="">
          {t(`types.${insight.type}.success`, {
            ...insight.successMeasure.params,
            day: values.day,
          })}
        </p>
      </div>
      <Evidence insight={insight} calendar={calendar} />
      {status}
      <div className="mt-auto flex flex-wrap gap-2">
        <Button asChild variant="outline" className="min-h-11">
          <Link href={actionHref(insight)} data-insight-action="">
            {t(`links.${insight.action.target}`)}
          </Link>
        </Button>
        {actions}
      </div>
    </article>
  );
}

function Evidence({ insight, calendar }: { insight: Insight; calendar: CalendarSystem }) {
  const t = useTranslations('insights.evidence');
  const tWeek = useTranslations('insights.weekdays');
  const tAll = useTranslations();
  const format = useFormatter();
  const localDate = useLocalDate(calendar);
  const dateOpts = { day: 'numeric', month: 'short', year: 'numeric' } as const;
  const range = (r: InsightEvidenceSide['range']) => ({
    from: localDate(r.from, dateOpts),
    to: localDate(r.to, dateOpts),
  });
  const { evidence } = insight;
  const comparison = evidence.comparison;
  const cell = (key: string, side: InsightEvidenceSide | null) => {
    const v = side?.values[key];
    if (v === undefined) return '—';
    if (key === 'share') return format.number(v, { style: 'percent', maximumFractionDigits: 0 });
    if (key === 'weekday') return tWeek(`w${v as Weekday}`);
    return format.number(v);
  };
  const sameRange =
    comparison !== null &&
    comparison.range.from === evidence.range.from &&
    comparison.range.to === evidence.range.to;
  return (
    <details className="group rounded-md border border-border" data-insight-evidence="">
      <summary className="flex min-h-11 cursor-pointer items-center px-3 text-sm font-medium text-text-primary outline-none focus-visible:ring-[3px] focus-visible:ring-accent/50">
        {t('why')}
      </summary>
      <div className="flex flex-col gap-2 border-t border-border p-3 text-sm text-text-secondary">
        <p data-insight-range="">{t('range', range(evidence.range))}</p>
        {comparison && !sameRange && (
          <p data-insight-comparison-range="">{t('comparisonRange', range(comparison.range))}</p>
        )}
        <p>
          {t('metric', {
            metric: tAll(metricLabelKey(insight.metricId) as Parameters<typeof tAll>[0]),
          })}
        </p>
        <p>
          {t('sample', {
            sampleSize: evidence.sampleSize,
            periods: evidence.periodsWithData,
          })}
        </p>
        <p>{t(`confidenceNote.${insight.confidence}`)}</p>
        <div className="overflow-x-auto">
          <table className="w-full text-start text-sm" data-insight-table="">
            <caption className="sr-only">{t('caption')}</caption>
            <thead>
              <tr className="border-b border-border">
                <th scope="col" className="py-1 pe-3 text-start font-medium">
                  {t('item')}
                </th>
                <th scope="col" className="py-1 pe-3 text-end font-medium">
                  {t('thisRange')}
                </th>
                {comparison && (
                  <th scope="col" className="py-1 text-end font-medium">
                    {t('comparison')}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {evidenceRows(insight).map((key) => (
                <tr key={key} className="border-b border-border last:border-b-0">
                  <th scope="row" className="py-1 pe-3 text-start font-normal">
                    {t(`values.${key as EvidenceKey}`)}
                  </th>
                  <td className="py-1 pe-3 text-end tabular-nums text-text-primary">
                    {cell(key, evidence)}
                  </td>
                  {comparison && (
                    <td className="py-1 text-end tabular-nums text-text-primary">
                      {cell(key, comparison)}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </details>
  );
}
