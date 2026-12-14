'use client';

import { Button, EmptyState, Skeleton } from '@habit/ui';
import { useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import { adminApi } from '@/lib/api/admin-api';
import type { BillingPage } from '@/lib/api/types';
import { ErrorAlert } from './error-text';

/**
 * Pieces shared by the Billing page's sections (P10-08 parts 1 and 2, ADR-0092, ADR-0095).
 */

/** A fresh idempotency key for one write attempt (a retried request reuses it). */
export function newRequestKey(): string {
  return globalThis.crypto.randomUUID();
}

/** Whether `text` is a plausible reason: 3–200 characters after trimming. */
export function validReason(text: string): boolean {
  const length = Array.from(text.trim()).length;
  return length >= 3 && length <= 200;
}

export function Code({ children }: { children: string }) {
  return (
    <span className="font-mono text-xs" dir="ltr">
      {children}
    </span>
  );
}

/** A cursor-paged list from the admin API (`?cursor=`), reloaded when the filter changes. */
export function usePagedList<T>(path: string, filter: Record<string, string>) {
  const [items, setItems] = useState<readonly T[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const key = JSON.stringify(filter);

  const load = useCallback(
    async (after: string | null) => {
      try {
        const query: Record<string, string> = JSON.parse(key) as Record<string, string>;
        const page = await adminApi.get<BillingPage<T>>(path, {
          ...query,
          ...(after ? { cursor: after } : {}),
        });
        setItems((list) => (after && list ? [...list, ...page.items] : page.items));
        setCursor(page.nextCursor);
        setError(null);
      } catch (caught) {
        setError(caught);
      }
    },
    [path, key],
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads from the API
    void load(null);
  }, [load]);

  return { items, cursor, error, more: () => void load(cursor) };
}

export function PagedList<T extends { id: string }>({
  list,
  render,
}: {
  list: { items: readonly T[] | null; cursor: string | null; error: unknown; more: () => void };
  render: (row: T) => React.ReactNode;
}) {
  const t = useTranslations('billing');
  if (list.items === null) {
    return list.error ? <ErrorAlert error={list.error} /> : <Skeleton className="h-16 w-full" />;
  }
  return (
    <>
      <ErrorAlert error={list.error} />
      {list.items.length === 0 ? (
        <EmptyState title={t('emptyTitle')} description={t('emptyDescription')} />
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {list.items.map((row) => (
            <li key={row.id} className="p-3">
              {render(row)}
            </li>
          ))}
        </ul>
      )}
      {list.cursor ? (
        <Button type="button" variant="outline" onClick={list.more}>
          {t('more')}
        </Button>
      ) : null}
    </>
  );
}
