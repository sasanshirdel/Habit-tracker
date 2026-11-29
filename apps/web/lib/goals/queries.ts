'use client';

import type {
  Goal,
  GoalList,
  GoalListState,
  GoalSort,
  GoalStatus,
  GoalType,
} from '@habit/shared-types';
import type { GoalCreateInput, GoalUpdateInput } from '@habit/shared-validation';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';
import { isApiError } from '@/lib/api/errors';
import { shouldRetryQuery } from '@/lib/api/query-client';

/**
 * Data layer of the goals screens (backlog P4-01, ADR-0039) on the P1-12 client and TanStack
 * Query. UX only: the API scopes and validates everything (owner-only, ADR-0019/0039).
 */

export const goalsQueryKey = ['goals'] as const;

export interface GoalFilters {
  state: GoalListState;
  status: GoalStatus | null;
  type: GoalType | null;
  /** A category id, `none` (uncategorised) or `null` (all). */
  categoryId: string | null;
  sort: GoalSort;
}

export const DEFAULT_GOAL_FILTERS: GoalFilters = {
  state: 'active',
  status: null,
  type: null,
  categoryId: null,
  sort: 'priority',
};

export function isNotFound(error: unknown): boolean {
  return isApiError(error) && error.status === 404;
}

export function useGoals(filters: GoalFilters) {
  return useQuery({
    queryKey: ['goals', 'list', filters] as const,
    queryFn: ({ signal }) =>
      api.get<GoalList>('/goals', {
        query: {
          state: filters.state,
          sort: filters.sort,
          status: filters.status ?? undefined,
          type: filters.type ?? undefined,
          categoryId: filters.categoryId ?? undefined,
        },
        signal,
      }),
    placeholderData: keepPreviousData,
  });
}

export function useGoal(goalId: string) {
  return useQuery({
    queryKey: ['goals', 'one', goalId] as const,
    queryFn: ({ signal }) => api.get<Goal>(`/goals/${goalId}`, { signal }),
    // 404s are final: never retried.
    retry: (count, error) => !isNotFound(error) && shouldRetryQuery(count, error),
  });
}

export function useCreateGoal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: GoalCreateInput) => api.post<Goal>('/goals', body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: goalsQueryKey }),
  });
}

export function useUpdateGoal() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: GoalUpdateInput }) =>
      api.patch<Goal>(`/goals/${id}`, body),
    onSuccess: (goal) => {
      queryClient.setQueryData(['goals', 'one', goal.id], goal);
      // Habit reads carry the linked goal's title and status (P4-03).
      void queryClient.invalidateQueries({ queryKey: ['habits'] });
      return queryClient.invalidateQueries({ queryKey: ['goals', 'list'] });
    },
  });
}

export type GoalLifecycleAction = 'archive' | 'restore' | 'delete' | 'undelete';

/** Archive, restore, delete (soft, restorable for 30 days) or undelete one goal. */
export function useGoalLifecycle() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      goal,
      action,
    }: {
      goal: Pick<Goal, 'id' | 'version'>;
      action: GoalLifecycleAction;
    }) =>
      action === 'delete'
        ? api.delete<void>(`/goals/${goal.id}`, { query: { expectedVersion: goal.version } })
        : api
            .post<Goal>(`/goals/${goal.id}/${action}`, undefined, {
              query: { expectedVersion: goal.version },
            })
            .then(() => undefined),
    onSuccess: (_result, { goal, action }) => {
      // Habit reads show whether the linked goal is archived or deleted (P4-03).
      void queryClient.invalidateQueries({ queryKey: ['habits'] });
      if (action !== 'delete') return queryClient.invalidateQueries({ queryKey: goalsQueryKey });
      // The page of a deleted goal is left right away: mark it stale without refetching (a
      // refetch would answer 404 while the page is still mounted).
      void queryClient.invalidateQueries({
        queryKey: ['goals', 'one', goal.id],
        refetchType: 'none',
      });
      return queryClient.invalidateQueries({ queryKey: ['goals', 'list'] });
    },
  });
}
