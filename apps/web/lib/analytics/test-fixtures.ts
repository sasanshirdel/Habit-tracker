import type {
  AnalyticsGranularity,
  AnalyticsMetricId,
  AnalyticsMetricsResponse,
  AnalyticsValue,
} from '@habit/shared-types';
import { ANALYTICS_METRIC_IDS } from '@habit/shared-types';

/** Test helper: an analytics answer with the given values per period (others `0`). */
export function metricsResponse(
  granularity: AnalyticsGranularity,
  periods: { start: string; end: string }[],
  values: Partial<Record<AnalyticsMetricId, AnalyticsValue[]>>,
  over: Partial<AnalyticsMetricsResponse> = {},
): AnalyticsMetricsResponse {
  const ids = Object.keys(values).length
    ? (Object.keys(values) as AnalyticsMetricId[])
    : [...ANALYTICS_METRIC_IDS];
  return {
    granularity,
    from: periods[0]?.start ?? '2030-01-01',
    to: periods.at(-1)?.end ?? '2030-01-01',
    today: '2030-01-09',
    timeZone: 'UTC',
    weekStart: 'monday',
    calendar: 'gregorian',
    ...over,
    metrics: ids.map((id) => ({
      id,
      unit: 'count',
      version: 1,
      periods: periods.map((p, i) => ({
        ...p,
        closed: p.end < (over.today ?? '2030-01-09'),
        source: 'live',
        value: values[id]?.[i] === undefined ? 0 : (values[id]![i] as AnalyticsValue),
        computedAt: '2030-01-09T00:00:00.000Z',
      })),
    })),
  };
}
