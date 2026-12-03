'use client';

import type { AiPlanDraft } from '@habit/shared-types';
import type {
  AiGoalBreakdownInput,
  AiPlanApplyInput,
  AiWeekPlanInput,
} from '@habit/shared-validation';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of AI goal breakdown and weekly planning (backlog P7-06, ADR-0066). Proposals are
 * drafts: nothing changes until `apply`, which the API runs once. The browser never talks to an
 * AI provider.
 */

export function useGoalBreakdown(goalId: string) {
  return useMutation({
    mutationFn: (body: AiGoalBreakdownInput) =>
      api.post<AiPlanDraft>(`/ai/goals/${encodeURIComponent(goalId)}/breakdown`, body),
  });
}

export function useWeekPlan() {
  return useMutation({
    mutationFn: (body: AiWeekPlanInput) => api.post<AiPlanDraft>('/ai/planning/week', body),
  });
}

/** Applies the kept items, then refetches what they changed (goals, tasks, the planner). */
export function useApplyPlanDraft() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...body }: AiPlanApplyInput & { id: string }) =>
      api.post<AiPlanDraft>(`/ai/plan-drafts/${encodeURIComponent(id)}/apply`, body),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['goals'] }),
        queryClient.invalidateQueries({ queryKey: ['tasks'] }),
        queryClient.invalidateQueries({ queryKey: ['planner'] }),
        queryClient.invalidateQueries({ queryKey: ['ai', 'usage'] }),
      ]),
  });
}

export function useDiscardPlanDraft() {
  return useMutation({
    mutationFn: (id: string) =>
      api.post<AiPlanDraft>(`/ai/plan-drafts/${encodeURIComponent(id)}/discard`),
  });
}
