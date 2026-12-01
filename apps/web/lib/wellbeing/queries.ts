'use client';

import type {
  MoodRecord,
  MoodRecordList,
  WellbeingSettings,
  WellbeingSummary,
} from '@habit/shared-types';
import type { MoodRecordCreateInput, WellbeingSettingsSaveInput } from '@habit/shared-validation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of wellbeing check-ins (backlog P5-05, ADR-0053) over `/wellbeing`. UX only: the API
 * refuses record reads and writes until the user opted in, scopes every read to the owner and
 * validates. The values are never sent anywhere else.
 */

export const wellbeingKey = ['wellbeing'] as const;
const settingsKey = ['wellbeing', 'settings'] as const;

export function useWellbeingSettings() {
  return useQuery({
    queryKey: settingsKey,
    queryFn: ({ signal }) => api.get<WellbeingSettings>('/wellbeing/settings', { signal }),
  });
}

/** The check-ins from `from` to `to` (local dates), newest first; only while enabled. */
export function useMoodRecords(range: { from: string; to: string }, enabled: boolean) {
  return useQuery({
    queryKey: ['wellbeing', 'records', range.from, range.to],
    queryFn: ({ signal }) =>
      api.get<MoodRecordList>('/wellbeing/records', { query: range, signal }),
    enabled,
  });
}

/** Per-day averages from `from` to `to`; only while enabled. */
export function useWellbeingSummary(range: { from: string; to: string }, enabled: boolean) {
  return useQuery({
    queryKey: ['wellbeing', 'summary', range.from, range.to],
    queryFn: ({ signal }) =>
      api.get<WellbeingSummary>('/wellbeing/summary', { query: range, signal }),
    enabled,
  });
}

function useInvalidate() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: wellbeingKey });
}

export function useSaveWellbeingSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: WellbeingSettingsSaveInput) =>
      api.put<WellbeingSettings>('/wellbeing/settings', body),
    onSuccess: (settings) => {
      queryClient.setQueryData(settingsKey, settings);
      void queryClient.invalidateQueries({ queryKey: wellbeingKey });
    },
  });
}

export function useCreateMoodRecord() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (body: MoodRecordCreateInput) => api.post<MoodRecord>('/wellbeing/records', body),
    onSuccess: () => void invalidate(),
  });
}

export function useDeleteMoodRecord() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(`/wellbeing/records/${id}`),
    onSettled: () => void invalidate(),
  });
}

export function useDeleteAllMoodRecords() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: () => api.delete<{ deleted: number }>('/wellbeing/records'),
    onSettled: () => void invalidate(),
  });
}
