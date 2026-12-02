'use client';

import type { Experiment, ExperimentList } from '@habit/shared-types';
import type { ExperimentCreateInput, ExperimentUpdateInput } from '@habit/shared-validation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';
import { recommendationsKey } from '@/lib/recommendations/recommendations';

/**
 * Data layer of improvement experiments on `/insights` (backlog P6-05, ADR-0059). The server
 * measures and evaluates (the engine's `evaluateExperiment`); the page only lists, starts,
 * cancels, asks for results once the window has closed and saves the conclusion. Every write
 * refreshes the experiments and the recommendations (an experiment moves its recommendation).
 */
export const experimentsKey = ['experiments'] as const;

export function useExperiments(enabled = true) {
  return useQuery({
    queryKey: experimentsKey,
    queryFn: ({ signal }) =>
      api.get<ExperimentList>('/experiments', { query: { limit: 100 }, signal }),
    enabled,
  });
}

function useRefresh() {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: experimentsKey }),
      queryClient.invalidateQueries({ queryKey: [...recommendationsKey, 'list'] }),
    ]);
}

export function useCreateExperiment() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: (body: ExperimentCreateInput) => api.post<Experiment>('/experiments', body),
    onSettled: refresh,
  });
}

type Versioned = { experiment: Pick<Experiment, 'id' | 'version'> };

export function useExperimentAction() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({ experiment, action }: Versioned & { action: 'cancel' | 'evaluate' }) =>
      api.post<Experiment>(`/experiments/${experiment.id}/${action}`, {
        expectedVersion: experiment.version,
      }),
    onSettled: refresh,
  });
}

export function useUpdateExperiment() {
  const refresh = useRefresh();
  return useMutation({
    mutationFn: ({
      experiment,
      ...body
    }: Versioned & Omit<ExperimentUpdateInput, 'expectedVersion'>) =>
      api.patch<Experiment>(`/experiments/${experiment.id}`, {
        ...body,
        expectedVersion: experiment.version,
      }),
    onSettled: refresh,
  });
}

/** `habits.completion_rate` → `habits_completion_rate` (message keys cannot hold dots). */
export const metricKey = (id: Experiment['metricId']) =>
  id.replace('.', '_') as
    'habits_completion_rate' | 'habits_weekday_completion' | 'tasks_on_time_rate' | 'focus_time';
