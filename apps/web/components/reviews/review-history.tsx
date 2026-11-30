'use client';

import type { CalendarSystem } from '@habit/localization';
import type { Review } from '@habit/shared-types';
import { Button, Skeleton } from '@habit/ui';
import { useLocale, useTranslations } from 'next-intl';
import { QueryError } from '@/components/status/query-error';
import type { Locale } from '@/lib/i18n/config';
import { Link } from '@/lib/i18n/navigation';
import { useReviewHistory } from '@/lib/reviews/queries';
import { periodLabel } from './period';

/** Past reviews, newest period first, ten at a time (backlog P4-09, ADR-0047). */
export function ReviewHistory({ calendar }: { calendar: CalendarSystem }) {
  const t = useTranslations('reviews.history');
  const tReviews = useTranslations('reviews');
  const locale = useLocale() as Locale;
  const history = useReviewHistory();
  const items: Review[] = history.data?.pages.flatMap((p) => p.items) ?? [];

  return (
    <section
      className="flex flex-col gap-3"
      aria-labelledby="review-history"
      data-review-history=""
    >
      <h2 id="review-history" className="text-lg font-semibold text-text-primary">
        {t('title')}
      </h2>
      {history.isError ? (
        <QueryError error={history.error} onRetry={() => void history.refetch()} />
      ) : !history.data ? (
        <div aria-busy="true" className="flex flex-col gap-2">
          <span className="sr-only">{t('loading')}</span>
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : items.length === 0 ? (
        <p className="text-text-secondary">{t('empty')}</p>
      ) : (
        <>
          <ul className="flex flex-col gap-2">
            {items.map((review) => {
              const rate = review.metrics?.plannedTasks.completionRate ?? null;
              return (
                <li key={review.id} data-review-history-item={review.status}>
                  <Link
                    href={`/reviews?kind=${review.kind}&date=${review.periodStart}`}
                    className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-border px-3 py-2 outline-none hover:bg-surface-secondary focus-visible:ring-[3px] focus-visible:ring-accent/50"
                  >
                    <span className="flex flex-col">
                      <span className="font-medium text-text-primary">
                        {t('item', {
                          kind: tReviews(`kinds.${review.kind}`),
                          period: periodLabel(review, locale, calendar, (from, to) =>
                            tReviews('range', { from, to }),
                          ),
                        })}
                      </span>
                      {review.answers.nextFocus && (
                        <span dir="auto" className="line-clamp-1 text-sm text-text-secondary">
                          {t('focus', { focus: review.answers.nextFocus })}
                        </span>
                      )}
                    </span>
                    <span className="text-sm text-text-secondary">
                      {review.status === 'completed'
                        ? rate === null
                          ? t('completed')
                          : t('completedRate', { ratio: rate / 100 })
                        : t('draft')}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
          {history.hasNextPage && (
            <Button
              type="button"
              variant="outline"
              className="min-h-11 self-start"
              disabled={history.isFetchingNextPage}
              onClick={() => void history.fetchNextPage()}
            >
              {t('more')}
            </Button>
          )}
        </>
      )}
    </section>
  );
}
