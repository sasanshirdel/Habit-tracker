'use client';

import type {
  Recommendation,
  RecommendationList,
  RecommendationStatus,
  RecommendationSyncResult,
} from '@habit/shared-types';
import type { RecommendationTransitionInput } from '@habit/shared-validation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of the recommendation lifecycle on `/insights` (backlog P6-04, ADR-0058). The page
 * first asks the server to turn current insights into recommendations (`POST
 * /recommendations/sync`, idempotent — once per visit), then lists them per tab. The server is
 * the authority for every move: the buttons only offer what the state machine allows.
 */

export const RECOMMENDATION_TABS = ['active', 'accepted', 'archived'] as const;
export type RecommendationTab = (typeof RECOMMENDATION_TABS)[number];

/** The states each tab lists. */
export const TAB_STATUSES: Record<RecommendationTab, readonly RecommendationStatus[]> = {
  active: ['presented'],
  accepted: ['accepted', 'experimenting', 'evaluated'],
  archived: ['rejected', 'archived'],
};

export const recommendationsKey = ['recommendations'] as const;
const syncKey = ['recommendations', 'sync'] as const;
const listKey = (tab: RecommendationTab) => ['recommendations', 'list', tab] as const;

/** One sync per visit (the answer only says what changed). */
export function useRecommendationSync() {
  return useQuery({
    queryKey: syncKey,
    queryFn: () => api.post<RecommendationSyncResult>('/recommendations/sync'),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
  });
}

export function useRecommendations(tab: RecommendationTab, enabled: boolean) {
  return useQuery({
    queryKey: listKey(tab),
    queryFn: ({ signal }) =>
      api.get<RecommendationList>('/recommendations', {
        query: { status: TAB_STATUSES[tab].join(','), limit: 100 },
        signal,
      }),
    enabled,
  });
}

/** Moves one recommendation; every list is read again afterwards (a move changes two tabs). */
export function useTransitionRecommendation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      recommendation,
      ...body
    }: Omit<RecommendationTransitionInput, 'expectedVersion'> & {
      recommendation: Pick<Recommendation, 'id' | 'version'>;
    }) =>
      api.post<Recommendation>(`/recommendations/${recommendation.id}/transition`, {
        ...body,
        expectedVersion: recommendation.version,
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: [...recommendationsKey, 'list'] }),
  });
}

/** The tab a state is listed under. */
export function tabOf(status: RecommendationStatus): RecommendationTab | null {
  for (const tab of RECOMMENDATION_TABS) if (TAB_STATUSES[tab].includes(status)) return tab;
  return null;
}

/** The count a tab shows, from the list's per-state counts. */
export function tabCount(counts: RecommendationList['counts'], tab: RecommendationTab): number {
  return TAB_STATUSES[tab].reduce((n, s) => n + counts[s], 0);
}
