'use client';

import type { AiContextPreview, AiSettings, AiUsageResponse } from '@habit/shared-types';
import type { AiSettingsSaveInput } from '@habit/shared-validation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of the AI coach settings (backlog P7-03, ADR-0063) over `/ai/settings`,
 * `/ai/context-preview`, `/ai/usage` and `/ai/conversations`. UX only: the API enforces the
 * opt-in, scopes every read to the owner and builds the context; the browser never talks to an AI
 * provider.
 */

export const aiKey = ['ai'] as const;
const settingsKey = ['ai', 'settings'] as const;

export function useAiSettings() {
  return useQuery({
    queryKey: settingsKey,
    queryFn: ({ signal }) => api.get<AiSettings>('/ai/settings', { signal }),
  });
}

export function useAiUsage() {
  return useQuery({
    queryKey: ['ai', 'usage'],
    queryFn: ({ signal }) => api.get<AiUsageResponse>('/ai/usage', { signal }),
  });
}

/** "What the coach sees"; only fetched while the preview is open. */
export function useAiContextPreview(enabled: boolean) {
  return useQuery({
    queryKey: ['ai', 'context-preview'],
    queryFn: ({ signal }) => api.get<AiContextPreview>('/ai/context-preview', { signal }),
    enabled,
  });
}

/** Saves the opt-in or source toggles; a toggle flips at once and rolls back if the save fails. */
export function useSaveAiSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: AiSettingsSaveInput) => api.put<AiSettings>('/ai/settings', body),
    onMutate: async (body) => {
      if (!body.sources) return { previous: undefined };
      await queryClient.cancelQueries({ queryKey: settingsKey });
      const previous = queryClient.getQueryData<AiSettings>(settingsKey);
      if (previous) {
        const sources = { ...previous.sources };
        for (const [key, value] of Object.entries(body.sources)) {
          if (typeof value === 'boolean') sources[key as keyof typeof sources] = value;
        }
        queryClient.setQueryData<AiSettings>(settingsKey, { ...previous, sources });
      }
      return { previous };
    },
    onError: (_error, _body, context) => {
      if (context?.previous) queryClient.setQueryData(settingsKey, context.previous);
    },
    onSuccess: (settings) => {
      queryClient.setQueryData(settingsKey, settings);
      void queryClient.invalidateQueries({ queryKey: aiKey });
    },
  });
}

export function useDeleteAiHistory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.delete<{ deleted: number }>('/ai/conversations'),
    onSettled: () => void queryClient.invalidateQueries({ queryKey: aiKey }),
  });
}
