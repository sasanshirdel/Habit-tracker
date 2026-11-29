'use client';

import type { GoalLinks, HabitDetail, Paginated, Task, TaskList } from '@habit/shared-types';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';
import { shouldRetryQuery } from '@/lib/api/query-client';
import { isNotFound } from './queries';

/**
 * Data layer of a goal's links (backlog P4-03, ADR-0042): what contributes to a goal, the habits
 * and tasks that could be linked, and linking / unlinking — which is an edit of the habit or task
 * (`goalId`), never of the goal. UX only: the API scopes every id to the signed-in user.
 */

export const goalLinksKey = (goalId: string) => ['goals', 'links', goalId] as const;

export function useGoalLinks(goalId: string) {
  return useQuery({
    queryKey: goalLinksKey(goalId),
    queryFn: ({ signal }) => api.get<GoalLinks>(`/goals/${goalId}/links`, { signal }),
    retry: (count, error) => !isNotFound(error) && shouldRetryQuery(count, error),
  });
}

/** Active habits that contribute to no goal yet (candidates for linking). */
export function useUnlinkedHabits(enabled: boolean) {
  return useQuery({
    queryKey: ['habits', 'unlinked'] as const,
    queryFn: ({ signal }) =>
      api.get<Paginated<HabitDetail>>('/habits', {
        query: { goalId: 'none', limit: 100 },
        signal,
      }),
    select: (page) => page.data.map((detail) => detail.habit),
    enabled,
  });
}

/** Active top-level tasks that contribute to no goal yet (candidates for linking). */
export function useUnlinkedTasks(enabled: boolean) {
  return useQuery({
    queryKey: ['tasks', 'unlinked'] as const,
    queryFn: ({ signal }) =>
      api.get<TaskList>('/tasks', {
        query: { goalId: 'none', parentId: 'none', sort: 'due_date' },
        signal,
      }),
    select: (list): Task[] => list.data,
    enabled,
  });
}

export type GoalLinkWrite = {
  kind: 'habit' | 'task';
  id: string;
  /** The goal to link, or `null` to unlink. */
  goalId: string | null;
  /** The habit's or task's version last seen. */
  expectedVersion: number;
};

function refreshLinks(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: ['goals', 'links'] }),
    queryClient.invalidateQueries({ queryKey: ['habits'] }),
    queryClient.invalidateQueries({ queryKey: ['tasks'] }),
  ]);
}

/** Links a habit or task to a goal, or unlinks it (`goalId: null`). */
export function useGoalLinkWrite() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ kind, id, goalId, expectedVersion }: GoalLinkWrite) =>
      kind === 'habit'
        ? api.patch<HabitDetail>(`/habits/${id}`, { goalId, expectedVersion }).then(() => undefined)
        : api.patch<Task>(`/tasks/${id}`, { goalId, expectedVersion }).then(() => undefined),
    onSettled: () => refreshLinks(queryClient),
  });
}
