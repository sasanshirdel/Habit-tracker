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

export function useSaveAiSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: AiSettingsSaveInput) => api.put<AiSettings>('/ai/settings', body),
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
