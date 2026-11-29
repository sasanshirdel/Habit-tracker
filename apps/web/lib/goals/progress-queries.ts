'use client';

import type { Goal, GoalProgress } from '@habit/shared-types';
import type {
  GoalMilestoneCreateInput,
  GoalMilestoneUpdateInput,
  GoalProgressEntryCreateInput,
} from '@habit/shared-validation';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';
import { shouldRetryQuery } from '@/lib/api/query-client';
import { isNotFound } from './queries';

/**
 * Data layer of a goal's milestones and progress history (backlog P4-02, ADR-0041). Every API
 * answer is the goal's whole progress view, so one cache entry per goal holds it; each write also
 * bumps the goal's version, so the goal itself is refreshed after it.
 */

export const goalProgressKey = (goalId: string) => ['goals', 'progress', goalId] as const;

export function useGoalProgress(goalId: string) {
  return useQuery({
    queryKey: goalProgressKey(goalId),
    queryFn: ({ signal }) => api.get<GoalProgress>(`/goals/${goalId}/progress`, { signal }),
    retry: (count, error) => !isNotFound(error) && shouldRetryQuery(count, error),
  });
}

function applied(queryClient: QueryClient, goalId: string, view: GoalProgress) {
  queryClient.setQueryData(goalProgressKey(goalId), view);
  // Milestone and progress writes bump the goal's version: keep the goal's copy current.
  queryClient.setQueryData<Goal>(['goals', 'one', goalId], (goal) =>
    goal ? { ...goal, version: view.goalVersion } : goal,
  );
  return queryClient.invalidateQueries({ queryKey: ['goals', 'list'] });
}

export type GoalProgressWrite =
  | { action: 'addMilestone'; body: GoalMilestoneCreateInput }
  | { action: 'updateMilestone'; milestoneId: string; body: GoalMilestoneUpdateInput }
  | { action: 'deleteMilestone'; milestoneId: string; expectedVersion: number }
  | { action: 'reorderMilestones'; milestoneIds: string[]; expectedVersion: number }
  | { action: 'addEntry'; body: GoalProgressEntryCreateInput };

function send(goalId: string, write: GoalProgressWrite): Promise<GoalProgress> {
  const base = `/goals/${goalId}`;
  switch (write.action) {
    case 'addMilestone':
      return api.post<GoalProgress>(`${base}/milestones`, write.body);
    case 'updateMilestone':
      return api.patch<GoalProgress>(`${base}/milestones/${write.milestoneId}`, write.body);
    case 'deleteMilestone':
      return api.delete<GoalProgress>(`${base}/milestones/${write.milestoneId}`, {
        query: { expectedVersion: write.expectedVersion },
      });
    case 'reorderMilestones':
      return api.put<GoalProgress>(`${base}/milestones/order`, {
        milestoneIds: write.milestoneIds,
        expectedVersion: write.expectedVersion,
      });
    case 'addEntry':
      return api.post<GoalProgress>(`${base}/progress-entries`, write.body);
  }
}

/** Every milestone and progress write of one goal (one cache entry to update). */
export function useGoalProgressWrite(goalId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (write: GoalProgressWrite) => send(goalId, write),
    onSuccess: (view) => applied(queryClient, goalId, view),
    onError: () => queryClient.invalidateQueries({ queryKey: goalProgressKey(goalId) }),
  });
}
