'use client';

import { addDays, localDateAt } from '@habit/habit-engine';
import type { CalendarSystem } from '@habit/localization';
import { REVIEW_KINDS, type ReviewKind } from '@habit/shared-types';
import { Button, Skeleton } from '@habit/ui';
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useSearchParams } from 'next/navigation';
import { QueryError } from '@/components/status/query-error';
import { usePreferences } from '@/lib/account/preferences';
import type { Locale } from '@/lib/i18n/config';
import { usePathname, useRouter } from '@/lib/i18n/navigation';
import { useReviewPreview } from '@/lib/reviews/queries';
import { GeneratedReviews } from './generated-reviews';
import { periodLabel } from './period';
import { ReviewFlow } from './review-flow';
import { ReviewHistory } from './review-history';

const LOCAL_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function parseReviewKind(value: string | null): ReviewKind {
  return value === 'weekly' ? 'weekly' : 'daily';
}

/**
 * The reviews screen (backlog P4-09, ADR-0047): pick a day or a week (`?kind=daily|weekly`,
 * `?date=`), walk the guided review of that period, and browse past reviews. Every number comes
 * from `GET /reviews/preview` (live) or the review's frozen snapshot. P6-06 (ADR-0060): the
 * generated weekly and monthly reviews sit between the guided review and the history.
 */
export function ReviewsView() {
  const t = useTranslations('reviews');
  const locale = useLocale() as Locale;
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const prefs = usePreferences();
  const timeZone = prefs.data?.timezone ?? 'UTC';
  const calendar: CalendarSystem = prefs.data?.calendar ?? 'gregorian';
  const today = localDateAt(new Date(), timeZone);
  const kind = parseReviewKind(params.get('kind'));
  const paramDate = params.get('date');
  const date = paramDate && LOCAL_DATE.test(paramDate) ? paramDate : today;
  const preview = useReviewPreview(kind, date, prefs.isSuccess);
  const data = preview.data;
  const rtl = locale === 'fa';
  const Prev = rtl ? ChevronRightIcon : ChevronLeftIcon;
  const Next = rtl ? ChevronLeftIcon : ChevronRightIcon;
  const step = kind === 'weekly' ? 7 : 1;

  const navigate = (next: { kind?: ReviewKind; date?: string }) => {
    const query = new URLSearchParams(params.toString());
    if (next.kind) query.set('kind', next.kind);
    if (next.date) query.set('date', next.date);
    router.replace(`${pathname}?${query.toString()}`, { scroll: false });
  };

  return (
    <div className="flex flex-col gap-8" data-reviews="" data-review-kind={kind}>
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t('kinds.label')}
            className="inline-flex rounded-lg border border-border p-1"
          >
            {REVIEW_KINDS.map((k) => (
              <Button
                key={k}
                type="button"
                size="sm"
                variant={k === kind ? 'secondary' : 'ghost'}
                aria-pressed={k === kind}
                className="min-h-11 md:min-h-9"
                onClick={() => navigate({ kind: k })}
              >
                {t(`kinds.${k}`)}
              </Button>
            ))}
          </div>
          <div role="group" aria-label={t('nav.label')} className="flex items-center gap-1">
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="size-11"
              aria-label={kind === 'weekly' ? t('nav.previousWeek') : t('nav.previousDay')}
              onClick={() => navigate({ date: addDays(date, -step) })}
            >
              <Prev aria-hidden="true" />
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => navigate({ date: today })}
            >
              {kind === 'weekly' ? t('nav.thisWeek') : t('nav.today')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="size-11"
              aria-label={kind === 'weekly' ? t('nav.nextWeek') : t('nav.nextDay')}
              onClick={() => navigate({ date: addDays(date, step) })}
            >
              <Next aria-hidden="true" />
            </Button>
          </div>
          {data && (
            <p
              className="text-sm font-medium text-text-primary"
              data-review-period={data.periodStart}
            >
              {periodLabel(data, locale, calendar, (from, to) => t('range', { from, to }))}
            </p>
          )}
        </div>

        {preview.isError ? (
          <QueryError error={preview.error} onRetry={() => void preview.refetch()} />
        ) : !data || data.kind !== kind ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            <span className="sr-only">{t('loading')}</span>
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : (
          <ReviewFlow
            key={`${data.kind}:${data.periodStart}`}
            preview={data}
            kind={kind}
            date={data.periodStart}
            calendar={calendar}
          />
        )}
      </div>

      <GeneratedReviews calendar={calendar} />

      <ReviewHistory calendar={calendar} />
    </div>
  );
}
