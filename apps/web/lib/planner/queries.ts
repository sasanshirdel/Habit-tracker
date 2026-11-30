'use client';

import type {
  PlannerAvailability,
  PlannerAvailabilityDay,
  PlannerBlock,
  PlannerView,
  TaskList,
} from '@habit/shared-types';
import type { PlannerBlockCreateInput, PlannerBlockUpdateInput } from '@habit/shared-validation';
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of the planner (backlog P4-07, ADR-0045) over `GET /planner`, block writes and
 * availability. UX only: the API scopes, validates and computes the conflicts.
 */

export const plannerKey = ['planner'] as const;
const viewsKey = ['planner', 'view'] as const;

export function usePlanner(from: string, to: string, enabled = true) {
  return useQuery({
    queryKey: [...viewsKey, from, to] as const,
    queryFn: ({ signal }) => api.get<PlannerView>('/planner', { query: { from, to }, signal }),
    placeholderData: keepPreviousData,
    enabled,
  });
}

/** The user's active top-level tasks (the tray keeps the open ones without a block). */
export function usePlannerTasks() {
  return useQuery({
    queryKey: ['tasks', 'list', 'planner'] as const,
    queryFn: ({ signal }) =>
      api.get<TaskList>('/tasks', {
        query: { state: 'active', parentId: 'none', sort: 'priority' },
        signal,
      }),
  });
}

function refresh(queryClient: ReturnType<typeof useQueryClient>) {
  return queryClient.invalidateQueries({ queryKey: plannerKey });
}

export function useCreateBlock() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: PlannerBlockCreateInput) => api.post<PlannerBlock>('/planner/blocks', body),
    onSuccess: (block) => {
      // Show the new block at once (focus returns to it), then refetch the conflicts.
      queryClient.setQueriesData<PlannerView>({ queryKey: viewsKey }, (view) =>
        view && block.date >= view.from && block.date <= view.to
          ? { ...view, blocks: [...view.blocks, block] }
          : view,
      );
      return refresh(queryClient);
    },
  });
}

/**
 * Moves, resizes or edits a block. Optimistic: every cached view shows the change at once and
 * gets its snapshot back if the API refuses (a `409 VERSION_CONFLICT` included).
 */
export function useUpdateBlock() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      block,
      body,
    }: {
      block: Pick<PlannerBlock, 'id' | 'version'>;
      body: PlannerBlockUpdateInput;
    }) =>
      api.patch<PlannerBlock>(`/planner/blocks/${block.id}`, {
        ...body,
        expectedVersion: block.version,
      }),
    onMutate: async ({ block, body }) => {
      await queryClient.cancelQueries({ queryKey: viewsKey });
      const snapshot = queryClient.getQueriesData<PlannerView>({ queryKey: viewsKey });
      queryClient.setQueriesData<PlannerView>({ queryKey: viewsKey }, (view) =>
        view
          ? {
              ...view,
              blocks: view.blocks.map((b) =>
                b.id === block.id
                  ? {
                      ...b,
                      ...(body.date === undefined ? {} : { date: body.date }),
                      ...(body.startMinute === undefined ? {} : { startMinute: body.startMinute }),
                      ...(body.endMinute === undefined ? {} : { endMinute: body.endMinute }),
                    }
                  : b,
              ),
            }
          : view,
      );
      return { snapshot };
    },
    onError: (_error, _vars, context) => {
      for (const [key, data] of context?.snapshot ?? []) queryClient.setQueryData(key, data);
    },
    onSettled: () => refresh(queryClient),
  });
}

export function useDeleteBlock() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (block: Pick<PlannerBlock, 'id' | 'version'>) =>
      api.delete<void>(`/planner/blocks/${block.id}`, {
        query: { expectedVersion: block.version },
      }),
    onSettled: () => refresh(queryClient),
  });
}

export function useSaveAvailability() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (days: PlannerAvailabilityDay[]) =>
      api.put<PlannerAvailability>('/planner/availability', { days }),
    onSettled: () => refresh(queryClient),
  });
}
