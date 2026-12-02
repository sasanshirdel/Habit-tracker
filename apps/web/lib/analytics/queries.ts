'use client';

import type { AnalyticsDefinitionsResponse, AnalyticsMetricsResponse } from '@habit/shared-types';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of the performance dashboard (backlog P6-02, ADR-0056) over the P6-01 analytics API
 * (ADR-0055): the registry's definitions (static per release, so cached for the session) and
 * per-period metric values. The previous answer stays on screen while the next one loads.
 */

export const analyticsKey = ['analytics'] as const;

export function useAnalyticsDefinitions() {
  return useQuery({
    queryKey: [...analyticsKey, 'definitions'],
    queryFn: ({ signal }) =>
      api.get<AnalyticsDefinitionsResponse>('/analytics/definitions', { signal }),
    staleTime: Infinity,
  });
}

export interface AnalyticsMetricsParams {
  ids?: string;
  period: 'day' | 'week' | 'month';
  from: string;
  to: string;
}

export function useAnalyticsMetrics(params: AnalyticsMetricsParams | null) {
  return useQuery({
    queryKey: [...analyticsKey, 'metrics', params],
    queryFn: ({ signal }) =>
      api.get<AnalyticsMetricsResponse>('/analytics/metrics', {
        query: { ...params },
        signal,
      }),
    enabled: params !== null,
    placeholderData: keepPreviousData,
  });
}
