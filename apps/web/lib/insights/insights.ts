'use client';

import type { Insight, InsightsResponse } from '@habit/shared-types';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of the insights page (backlog P6-03, ADR-0057) over `GET /insights`: insights are
 * computed on read from whole weeks that ended, so an answer stays valid for the session's
 * minutes; it is refetched when the page is opened again.
 */
export const insightsKey = ['insights'] as const;

export function useInsights() {
  return useQuery({
    queryKey: insightsKey,
    queryFn: ({ signal }) => api.get<InsightsResponse>('/insights', { signal }),
    staleTime: 5 * 60_000,
  });
}

/** Where an insight's suggested action leads (in-app paths; the server sends no URL). */
export function actionHref(insight: Insight): string {
  switch (insight.action.target) {
    case 'habit':
      return insight.subject.id ? `/habits/${insight.subject.id}` : '/habits';
    case 'habits':
      return '/habits';
    case 'overview':
      return '/overview';
    case 'tasks':
      return '/tasks';
    case 'planner':
      return '/planner';
  }
}

/** Rows of the evidence table: the keys of both sides, this range's order first. */
export function evidenceRows(insight: Insight): string[] {
  const keys = Object.keys(insight.evidence.values);
  for (const k of Object.keys(insight.evidence.comparison?.values ?? {})) {
    if (!keys.includes(k)) keys.push(k);
  }
  return keys;
}

/** The ISO weekday (1..7) an insight is about, if any. */
export function weekdayOf(insight: Insight): number | null {
  const w = insight.description.params.weekday;
  return typeof w === 'number' && w >= 1 && w <= 7 ? w : null;
}
