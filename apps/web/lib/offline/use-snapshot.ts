'use client';

import { useEffect, useState } from 'react';
import { isApiError } from '@/lib/api/errors';
import { offlineSync, useOfflineState } from './client';
import type { OfflineOp, SnapshotKey } from './store';

/** The parts of a TanStack query result the snapshot needs. */
interface QueryLike<T> {
  data: T | undefined;
  isError: boolean;
  error: unknown;
  fetchStatus: string;
  dataUpdatedAt: number;
}

/** The read could not reach the API (as opposed to the API refusing it). */
export function isUnreachable(error: unknown): boolean {
  return isApiError(error) && (error.code === 'NETWORK_ERROR' || error.code === 'TIMEOUT');
}

export interface OfflineView<T> {
  data: T;
  savedAt: number;
}

/**
 * Keeps a screen's last good read on the device and gives it back while the API cannot be reached
 * (backlog P8-02, ADR-0068 §3): every successful read of the default view is reduced by
 * `toSnapshot` and saved; when the read fails without a response, or waits offline with nothing
 * cached, the saved snapshot is returned with the writes still queued applied (`withPending`).
 */
export function useOfflineSnapshot<T>(
  key: SnapshotKey,
  query: QueryLike<T>,
  options: {
    enabled: boolean;
    toSnapshot: (data: T) => T | null;
    withPending: (data: T, ops: readonly OfflineOp[]) => T;
  },
): OfflineView<T> | null {
  const { enabled, toSnapshot, withPending } = options;
  const { userId, pending } = useOfflineState();
  const [view, setView] = useState<OfflineView<T> | null>(null);

  // Save each fresh read (the default view only).
  const { data, dataUpdatedAt } = query;
  useEffect(() => {
    if (!enabled || !userId || data === undefined) return;
    const reduced = toSnapshot(data);
    if (reduced !== null) void offlineSync.saveSnapshot(key, reduced).catch(() => undefined);
  }, [enabled, userId, data, dataUpdatedAt, key, toSnapshot]);

  const unreachable = query.isError
    ? isUnreachable(query.error)
    : query.data === undefined && query.fetchStatus === 'paused';
  const wanted = enabled && !!userId && unreachable;

  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    void (async () => {
      const [saved, ops] = await Promise.all([
        offlineSync.readSnapshot<T>(key),
        offlineSync.pendingOps(),
      ]);
      if (cancelled) return;
      setView(saved ? { data: withPending(saved.data, ops), savedAt: saved.savedAt } : null);
    })().catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [wanted, key, pending, withPending]);

  return wanted ? view : null;
}
