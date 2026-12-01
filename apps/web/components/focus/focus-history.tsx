'use client';

import type { FocusSession } from '@habit/shared-types';
import { Button, Skeleton } from '@habit/ui';
import { useFormatter, useTranslations } from 'next-intl';
import { QueryError } from '@/components/status/query-error';
import { useDateDisplay } from '@/lib/account/preferences';
import { useFocusHistory } from '@/lib/focus/queries';

/** Ended focus blocks of the last 30 days, newest first, with the range totals (ADR-0049). */
export function FocusHistory() {
  const t = useTranslations('focus.history');
  const format = useFormatter();
  const display = useDateDisplay();
  const history = useFocusHistory();
  const items: FocusSession[] = history.data?.pages.flatMap((p) => p.items) ?? [];
  const totals = history.data?.pages[0]?.totals;

  return (
    <section className="flex flex-col gap-3" aria-labelledby="focus-history" data-focus-history="">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="focus-history" className="text-lg font-semibold text-text-primary">
          {t('title')}
        </h2>
        {totals && (
          <p className="text-sm text-text-secondary" data-focus-history-totals="">
            {t('totals', {
              minutes: Math.floor(totals.focusSeconds / 60),
              count: totals.completedSessions,
            })}
          </p>
        )}
      </div>
      {history.isError ? (
        <QueryError error={history.error} onRetry={() => void history.refetch()} />
      ) : !history.data ? (
        <div aria-busy="true" className="flex flex-col gap-2">
          <span className="sr-only">{t('loading')}</span>
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-14 w-full" />
        </div>
      ) : items.length === 0 ? (
        <p className="text-text-secondary" data-focus-history-empty="">
          {t('empty')}
        </p>
      ) : (
        <>
          <ul className="flex flex-col gap-2">
            {items.map((session) => (
              <li
                key={session.id}
                className="flex min-h-11 flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg border border-border px-3 py-2"
                data-focus-history-item={session.status}
              >
                <span className="flex min-w-0 flex-col">
                  <span className="font-medium text-text-primary">
                    {format.dateTime(new Date(session.startedAt), {
                      day: 'numeric',
                      month: 'short',
                      hour: 'numeric',
                      minute: '2-digit',
                      ...display,
                    })}
                  </span>
                  {(session.task || session.goal || session.note) && (
                    <span dir="auto" className="line-clamp-1 text-sm text-text-secondary">
                      {[session.task?.title, session.goal?.title, session.note]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  )}
                </span>
                <span className="text-sm text-text-secondary">
                  {t(session.status === 'completed' ? 'completed' : 'abandoned', {
                    minutes: Math.floor((session.actualSeconds ?? 0) / 60),
                  })}
                </span>
              </li>
            ))}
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
