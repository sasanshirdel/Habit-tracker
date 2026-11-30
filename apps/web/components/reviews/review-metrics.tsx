'use client';

import type { CalendarSystem } from '@habit/localization';
import type { ReviewMetrics as Metrics } from '@habit/shared-types';
import { PLANNER_CONFLICT_TYPES } from '@habit/shared-types';
import { useLocale, useTranslations } from 'next-intl';
import { useDuration } from '@/components/planner/planner-board';
import type { Locale } from '@/lib/i18n/config';
import { shortDate } from '@/lib/tasks/format';

const KINDS = ['task', 'focus', 'break', 'event'] as const;

/**
 * The planned-versus-actual summary of a review (backlog P4-09, ADR-0047): every number comes
 * from the API (the engine's `reviewMetrics`) and is said in words; the bar only repeats the
 * completion rate the text already gives, so nothing relies on colour.
 */
export function ReviewMetrics({
  metrics,
  calendar,
}: {
  metrics: Metrics;
  calendar: CalendarSystem;
}) {
  const t = useTranslations('reviews.metrics');
  const tKinds = useTranslations('planner.kinds');
  const tConflicts = useTranslations('planner.conflicts');
  const locale = useLocale() as Locale;
  const duration = useDuration();
  const { plannedTasks, planned, completed, estimates, conflicts } = metrics;
  const rate = plannedTasks.completionRate;

  return (
    <div className="flex flex-col gap-4" data-review-metrics="">
      <section
        className="flex flex-col gap-2 rounded-lg border border-border p-4"
        data-review-metric="completion"
        aria-labelledby="review-metric-completion"
      >
        <h3 id="review-metric-completion" className="font-semibold text-text-primary">
          {t('completion.title')}
        </h3>
        {rate === null ? (
          <p className="text-text-secondary">{t('completion.none')}</p>
        ) : (
          <>
            <p className="text-lg font-semibold text-text-primary">
              {t('completion.value', {
                doneCount: plannedTasks.done,
                plannedCount: plannedTasks.planned,
                ratio: rate / 100,
              })}
            </p>
            <div
              className="h-2 w-full overflow-hidden rounded-full bg-surface-secondary"
              aria-hidden="true"
            >
              <div className="h-full rounded-full bg-accent" style={{ width: `${rate}%` }} />
            </div>
            <p className="text-sm text-text-secondary">
              {t('completion.minutes', {
                done: duration(plannedTasks.doneMinutes),
                notDone: duration(plannedTasks.notDoneMinutes),
              })}
            </p>
          </>
        )}
      </section>

      <div className="grid gap-4 sm:grid-cols-2">
        <section
          className="flex flex-col gap-2 rounded-lg border border-border p-4"
          data-review-metric="planned"
          aria-labelledby="review-metric-planned"
        >
          <h3 id="review-metric-planned" className="font-semibold text-text-primary">
            {t('planned.title')}
          </h3>
          <p className="text-text-primary">
            {t('planned.value', {
              planned: duration(planned.totalMinutes),
              available: duration(planned.availableMinutes),
            })}
          </p>
          <ul className="flex flex-col gap-0.5 text-sm text-text-secondary">
            {KINDS.map((kind) => (
              <li key={kind} data-review-kind={kind}>
                {t('planned.kind', { kind: tKinds(kind), minutes: duration(planned.byKind[kind]) })}
              </li>
            ))}
          </ul>
        </section>

        <section
          className="flex flex-col gap-2 rounded-lg border border-border p-4"
          data-review-metric="completed"
          aria-labelledby="review-metric-completed"
        >
          <h3 id="review-metric-completed" className="font-semibold text-text-primary">
            {t('completed.title')}
          </h3>
          <p className="text-text-primary">{t('completed.value', { count: completed.total })}</p>
          <p className="text-sm text-text-secondary">
            {t('completed.split', {
              plannedCount: completed.planned,
              unplannedCount: completed.unplanned,
            })}
          </p>
        </section>

        <section
          className="flex flex-col gap-2 rounded-lg border border-border p-4"
          data-review-metric="estimates"
          aria-labelledby="review-metric-estimates"
        >
          <h3 id="review-metric-estimates" className="font-semibold text-text-primary">
            {t('estimates.title')}
          </h3>
          {estimates.count === 0 ? (
            <p className="text-sm text-text-secondary">{t('estimates.none')}</p>
          ) : (
            <>
              <p className="text-text-primary">
                {t('estimates.value', {
                  estimated: duration(estimates.estimatedMinutes),
                  actual: duration(estimates.actualMinutes),
                  count: estimates.count,
                })}
              </p>
              <p className="text-sm text-text-secondary">
                {estimates.differenceMinutes > 0
                  ? t('estimates.longer', { minutes: duration(estimates.differenceMinutes) })
                  : estimates.differenceMinutes < 0
                    ? t('estimates.shorter', { minutes: duration(-estimates.differenceMinutes) })
                    : t('estimates.exact')}
              </p>
            </>
          )}
        </section>

        <section
          className="flex flex-col gap-2 rounded-lg border border-border p-4"
          data-review-metric="attention"
          aria-labelledby="review-metric-attention"
        >
          <h3 id="review-metric-attention" className="font-semibold text-text-primary">
            {t('attention.title')}
          </h3>
          <p className="text-text-primary" data-review-overdue={metrics.overdueOpen}>
            {t('attention.overdue', { count: metrics.overdueOpen })}
          </p>
          <p className="text-text-primary" data-review-conflicts={conflicts.total}>
            {t('attention.conflicts', { count: conflicts.total })}
          </p>
          {conflicts.total > 0 && (
            <ul className="flex flex-col gap-0.5 text-sm text-text-secondary">
              {PLANNER_CONFLICT_TYPES.filter((k) => conflicts.byKind[k] > 0).map((k) => (
                <li key={k}>
                  {t('attention.conflictKind', { kind: tConflicts(k), count: conflicts.byKind[k] })}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {metrics.days.length > 1 && (
        <div className="overflow-x-auto">
          <table className="w-full text-sm" data-review-days="">
            <caption className="pb-2 text-start font-semibold text-text-primary">
              {t('days.caption')}
            </caption>
            <thead>
              <tr className="border-b border-border text-text-secondary">
                <th scope="col" className="py-2 pe-2 text-start font-medium">
                  {t('days.day')}
                </th>
                <th scope="col" className="py-2 pe-2 text-start font-medium">
                  {t('days.planned')}
                </th>
                <th scope="col" className="py-2 text-start font-medium">
                  {t('days.completed')}
                </th>
              </tr>
            </thead>
            <tbody>
              {metrics.days.map((day) => (
                <tr key={day.date} className="border-b border-border last:border-0">
                  <th scope="row" className="py-2 pe-2 text-start font-normal text-text-primary">
                    {shortDate(day.date, locale, calendar)}
                  </th>
                  <td className="py-2 pe-2 text-text-primary">
                    {t('days.plannedValue', {
                      minutes: duration(day.plannedMinutes),
                      blocks: day.blockCount,
                    })}
                  </td>
                  <td className="py-2 text-text-primary">
                    {t('days.completedValue', { count: day.completedTasks })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
