'use client';

import type {
  HabitActivityItem,
  HabitCheckInResult,
  HabitDetail,
  HabitMetrics,
  HabitNote,
  HabitStatusRange,
  Paginated,
} from '@habit/shared-types';
import type { HabitNoteCreateInput, HabitNoteUpdateInput } from '@habit/shared-validation';
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { api } from '@/lib/api/api';
import { isApiError } from '@/lib/api/errors';
import { queryRetryDelay, shouldRetryQuery } from '@/lib/api/query-client';
import type { CellChange } from './optimistic';

/**
 * Data layer of the habit detail page (backlog P3-09, ADR-0037): the habit, its statuses (month
 * calendar, heatmap), metrics (stat tiles, trends), private notes and the activity log, plus the
 * writes (check-ins from the calendar, note CRUD). Every key sits under `['habits', 'detail',
 * id]`, so any habits write (which invalidates `['habits']`) refreshes the page too. UX only: the
 * API scopes everything to the owner (another user's habit answers 404).
 */

export const detailKey = (habitId: string) => ['habits', 'detail', habitId] as const;

/** A 404 from the API: no such habit of yours (missing, deleted or someone else's). */
export function isNotFound(error: unknown): boolean {
  return isApiError(error) && error.status === 404;
}

/** 404s are final: never retried. */
const retry = (count: number, error: unknown) =>
  !isNotFound(error) && shouldRetryQuery(count, error);

export function useHabitDetail(habitId: string) {
  return useQuery({
    queryKey: [...detailKey(habitId), 'habit'],
    queryFn: ({ signal }) => api.get<HabitDetail>(`/habits/${habitId}`, { signal }),
    retry,
  });
}

export function useHabitStatuses(habitId: string, from: string | null, to: string | null) {
  return useQuery({
    queryKey: [...detailKey(habitId), 'statuses', from, to],
    queryFn: ({ signal }) =>
      api.get<HabitStatusRange>(`/habits/${habitId}/statuses`, {
        query: { from: from!, to: to! },
        signal,
      }),
    enabled: from !== null && to !== null,
    placeholderData: keepPreviousData,
    retry,
  });
}

export function useHabitMetrics(habitId: string, from: string | null, to: string | null) {
  return useQuery({
    queryKey: [...detailKey(habitId), 'metrics', from, to],
    queryFn: ({ signal }) =>
      api.get<HabitMetrics>(`/habits/${habitId}/metrics`, {
        query: { from: from!, to: to! },
        signal,
      }),
    enabled: from !== null && to !== null,
    placeholderData: keepPreviousData,
    retry,
  });
}

const PAGE = 20;

export function useHabitNotes(habitId: string) {
  return useInfiniteQuery({
    queryKey: [...detailKey(habitId), 'notes'],
    queryFn: ({ signal, pageParam }) =>
      api.get<Paginated<HabitNote>>(`/habits/${habitId}/notes`, {
        query: { limit: PAGE, cursor: pageParam ?? undefined },
        signal,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.page.nextCursor,
    retry,
  });
}

export function useHabitActivity(habitId: string) {
  return useInfiniteQuery({
    queryKey: [...detailKey(habitId), 'activity'],
    queryFn: ({ signal, pageParam }) =>
      api.get<Paginated<HabitActivityItem>>(`/habits/${habitId}/activity`, {
        query: { limit: PAGE, cursor: pageParam ?? undefined },
        signal,
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.page.nextCursor,
    retry,
  });
}

/**
 * A check-in from the history calendar. Not optimistic (a past-day edit is deliberate and the
 * statuses, streaks and activity all change): the day shows a pending state, then every read of
 * the page and the weekly matrix refreshes. Idempotent by its operation id (ADR-0031), so it is
 * safe to retry.
 */
export function useDetailCheckIn(habitId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (change: CellChange & { operationId: string }) =>
      api.post<HabitCheckInResult>(`/habits/${habitId}/check-ins`, {
        operationId: change.operationId,
        localDate: change.date,
        action: change.action,
        ...(change.action === 'set' ? { value: change.value ?? 1 } : {}),
      }),
    retry: shouldRetryQuery,
    retryDelay: queryRetryDelay,
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['habits'] }),
  });
}

export function useCreateNote(habitId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: HabitNoteCreateInput) =>
      api.post<HabitNote>(`/habits/${habitId}/notes`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: detailKey(habitId) }),
  });
}

export function useUpdateNote(habitId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: HabitNoteUpdateInput }) =>
      api.patch<HabitNote>(`/habits/${habitId}/notes/${id}`, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: detailKey(habitId) }),
  });
}

export function useDeleteNote(habitId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(`/habits/${habitId}/notes/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: detailKey(habitId) }),
  });
}
