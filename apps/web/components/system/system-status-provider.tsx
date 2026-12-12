'use client';

import type { SystemStatusResponse } from '@habit/shared-types';
import { useQuery } from '@tanstack/react-query';
import { createContext, useContext, useMemo, type ReactNode } from 'react';
import type { ApiClient } from '@/lib/api/client';
import { systemStatusQuery } from '@/lib/system/status';

interface SystemStatusValue {
  /** `undefined` until loaded or when the read failed (then everything counts as available). */
  status: SystemStatusResponse | undefined;
  /** Re-reads the status now (the maintenance screen's "Try again"). */
  refresh: () => void;
  refreshing: boolean;
}

const SystemStatusContext = createContext<SystemStatusValue>({
  status: undefined,
  refresh: () => undefined,
  refreshing: false,
});

/**
 * Reads `GET /system/status` once for the subtree (backlog P10-12, ADR-0091): every minute, on
 * focus and reconnect, and at once when any request meets 503 `MAINTENANCE` /
 * `FEATURE_UNAVAILABLE` (query-client). Without this provider (tests, the landing page) every
 * module counts as available — the API stays the authority either way.
 */
export function SystemStatusProvider({
  children,
  client,
}: {
  children: ReactNode;
  client?: ApiClient;
}) {
  const query = useQuery(systemStatusQuery(client));
  const { data, refetch, isFetching } = query;
  const value = useMemo<SystemStatusValue>(
    () => ({ status: data, refresh: () => void refetch(), refreshing: isFetching }),
    [data, refetch, isFetching],
  );
  return <SystemStatusContext.Provider value={value}>{children}</SystemStatusContext.Provider>;
}

export function useSystemStatus(): SystemStatusValue {
  return useContext(SystemStatusContext);
}
