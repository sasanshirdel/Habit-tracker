'use client';

import type {
  HabitCategory,
  HabitCheckInResult,
  HabitDetail,
  HabitScheduleChangeOutcome,
  HabitWeek,
  Paginated,
} from '@habit/shared-types';
import type {
  HabitBatchCreateInput,
  HabitCategoryCreateRequest,
  HabitCreateInput,
  HabitScheduleChangeInput,
  HabitUpdateInput,
} from '@habit/shared-validation';
import { toast } from '@habit/ui';
import {
  keepPreviousData,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useCallback } from 'react';
import { api } from '@/lib/api/api';
import { useErrorMessage } from '@/lib/api/error-messages';
import { isApiError } from '@/lib/api/errors';
import { queryRetryDelay, shouldRetryQuery } from '@/lib/api/query-client';
import { sendOrQueue } from '@/lib/offline/client';
import { applyOptimistic, applyResult, restoreCell, type CellChange } from './optimistic';

/**
 * Data layer of the habits screen (backlog P3-07, ADR-0035) on the P1-12 client and TanStack
 * Query: the weekly matrix read (`GET /habits/week`, one request for every habit), categories,
 * archived habits, and the writes — check-ins (optimistic, idempotent, serialised per cell),
 * create/edit/schedule change, archive/restore/delete. UX only: the API scopes and validates
 * everything (owner-only, ADR-0019/0032).
 */

export const habitsQueryKey = ['habits'] as const;
export const weekQueryKey = (start: string | null, categoryId: string | null) =>
  ['habits', 'week', start ?? 'current', categoryId ?? 'all'] as const;
export const categoriesQueryKey = ['habits', 'categories'] as const;
export const archivedQueryKey = ['habits', 'archived'] as const;
const CHECK_IN_KEY = ['habits', 'check-in'] as const;

/** One week of every active habit (optionally one category); `start` null = this week. */
export function useHabitWeek(start: string | null, categoryId: string | null) {
  return useQuery({
    queryKey: weekQueryKey(start, categoryId),
    queryFn: ({ signal }) =>
      api.get<HabitWeek>('/habits/week', {
        query: { start: start ?? undefined, categoryId: categoryId ?? undefined },
        signal,
      }),
    // Week navigation keeps the previous week on screen until the next one arrives.
    placeholderData: keepPreviousData,
  });
}

export function useHabitCategories() {
  return useQuery({
    queryKey: categoriesQueryKey,
    queryFn: ({ signal }) =>
      api.get<Paginated<HabitCategory>>('/habit-categories', { query: { limit: 100 }, signal }),
    select: (page) => page.data,
  });
}

export function useArchivedHabits(enabled: boolean) {
  return useQuery({
    queryKey: archivedQueryKey,
    queryFn: ({ signal }) =>
      api.get<Paginated<HabitDetail>>('/habits', {
        query: { status: 'archived', limit: 100 },
        signal,
      }),
    select: (page) => page.data,
    enabled,
  });
}

/**
 * Refreshes every habits read (week, categories, archived) after a write, and the goal links
 * (P4-03): a habit edit may link or unlink a goal, and archive/delete change what a goal lists.
 */
function refreshHabits(queryClient: QueryClient) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: habitsQueryKey }),
    queryClient.invalidateQueries({ queryKey: ['goals', 'links'] }),
  ]);
}

// ── Check-ins ───────────────────────────────────────────────────────────────────────────────────

export interface CheckInVariables extends CellChange {
  /** The week read the cell belongs to. */
  queryKey: QueryKey;
  /** Generated once per user action and reused for every retry (idempotent, ADR-0031). */
  operationId: string;
}

/**
 * Check-ins of one cell run one after another: each reads `expectedVersion` from the cache when
 * it is sent, i.e. after the previous one's answer stored the record's new version — so a quick
 * set-then-clear of the same day does not conflict with itself.
 */
const cellChains = new Map<string, Promise<unknown>>();

async function sendCheckIn(queryClient: QueryClient, vars: CheckInVariables) {
  const week = queryClient.getQueryData<HabitWeek>(vars.queryKey);
  const row = week?.habits.find((r) => r.habit.id === vars.habitId);
  const index = row?.days.findIndex((d) => d.date === vars.date) ?? -1;
  const expectedVersion = row && index >= 0 ? (row.recordVersions[index] ?? null) : undefined;
  return api.post<HabitCheckInResult>(`/habits/${vars.habitId}/check-ins`, {
    operationId: vars.operationId,
    localDate: vars.date,
    action: vars.action,
    ...(vars.action === 'set' ? { value: vars.value ?? 1 } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
  });
}

function newOperationId(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * Records a day: the cell changes at once (optimistic), the API's answer replaces it; on an error
 * the cell is put back and a localized message is shown (a `VERSION_CONFLICT` also refetches).
 * Streaks, periods and the week summary refresh once no check-in is pending.
 */
export function useCheckIn(queryKey: QueryKey) {
  const queryClient = useQueryClient();
  const errorMessage = useErrorMessage();
  const t = useTranslations('habits.toast');
  const mutation = useMutation({
    mutationKey: CHECK_IN_KEY,
    mutationFn: (vars: CheckInVariables) => {
      const cell = `${vars.habitId}:${vars.date}`;
      const previous = cellChains.get(cell) ?? Promise.resolve();
      // Offline (or no response): queued under the same operation id and replayed later
      // (P8-02, ADR-0068); `null` = queued, the optimistic cell stays.
      const run = previous
        .catch(() => undefined)
        .then(() =>
          sendOrQueue(
            () => sendCheckIn(queryClient, vars),
            'habit.checkIn',
            {
              habitId: vars.habitId,
              date: vars.date,
              action: vars.action,
              ...(vars.value !== undefined ? { value: vars.value } : {}),
            },
            vars.operationId,
          ),
        );
      cellChains.set(cell, run);
      void run
        .finally(() => {
          if (cellChains.get(cell) === run) cellChains.delete(cell);
        })
        .catch(() => undefined);
      return run;
    },
    // Runs while offline too (it queues instead of pausing in memory).
    networkMode: 'always',
    // Safe to retry: the same operation id is applied once (transient failures only).
    retry: shouldRetryQuery,
    retryDelay: queryRetryDelay,
    onMutate: async (vars) => {
      await queryClient.cancelQueries({ queryKey: vars.queryKey });
      const previous = queryClient.getQueryData<HabitWeek>(vars.queryKey);
      if (previous) queryClient.setQueryData(vars.queryKey, applyOptimistic(previous, vars));
      return { previous };
    },
    onSuccess: (result, vars) => {
      if (result === null) return;
      queryClient.setQueryData<HabitWeek>(vars.queryKey, (week) =>
        week ? applyResult(week, vars.habitId, result) : week,
      );
    },
    onError: (error, vars, context) => {
      const previous = context?.previous;
      if (previous) {
        queryClient.setQueryData<HabitWeek>(vars.queryKey, (week) =>
          week ? restoreCell(week, previous, vars.habitId, vars.date) : week,
        );
      }
      toast({ title: t('checkInFailed'), description: errorMessage(error), variant: 'error' });
      if (isApiError(error) && error.code === 'VERSION_CONFLICT') {
        void queryClient.invalidateQueries({ queryKey: vars.queryKey });
      }
    },
    onSettled: (result) => {
      // Queued: nothing to refresh until it is replayed.
      if (result === null) return;
      // The last pending check-in refreshes streaks, periods and the summary (one read).
      if (queryClient.isMutating({ mutationKey: CHECK_IN_KEY }) === 1) {
        void queryClient.invalidateQueries({ queryKey: ['habits', 'week'] });
      }
    },
  });
  const { mutate } = mutation;
  // Stable while the week shown stays the same (memoised matrix rows re-render only on change).
  const keyText = JSON.stringify(queryKey);
  const checkIn = useCallback(
    (change: CellChange) =>
      mutate({
        ...change,
        queryKey: JSON.parse(keyText) as QueryKey,
        operationId: newOperationId(),
      }),
    [mutate, keyText],
  );
  return { checkIn, isPending: mutation.isPending };
}

// ── Habit writes ────────────────────────────────────────────────────────────────────────────────

export function useCreateHabit() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: HabitCreateInput) => api.post<HabitDetail>('/habits', body),
    onSuccess: () => refreshHabits(queryClient),
  });
}

export function useUpdateHabit() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: HabitUpdateInput }) =>
      api.patch<HabitDetail>(`/habits/${id}`, body),
    onSuccess: () => refreshHabits(queryClient),
  });
}

export function useChangeSchedule() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: HabitScheduleChangeInput }) =>
      api.post<HabitScheduleChangeOutcome>(`/habits/${id}/schedule-changes`, body),
    onSuccess: () => refreshHabits(queryClient),
  });
}

type LifecycleAction = 'archive' | 'restore' | 'delete';

/** Archive, restore or delete (soft, restorable for 30 days) one habit. */
export function useHabitLifecycle() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, action }: { id: string; action: LifecycleAction }) =>
      action === 'delete'
        ? api.delete<void>(`/habits/${id}`)
        : api.post<HabitDetail>(`/habits/${id}/${action}`).then(() => undefined),
    onSuccess: () => refreshHabits(queryClient),
  });
}

export function useCreateCategory() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: Partial<HabitCategoryCreateRequest> & { name: string }) =>
      api.post<HabitCategory>('/habit-categories', body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: categoriesQueryKey }),
  });
}

/** What `POST /habits/from-templates` answers (P3-10, ADR-0038). */
export interface HabitBatchOutcome {
  habitIds: string[];
  categoriesCreated: number;
  replayed: boolean;
}

/**
 * Adds customised templates (the library's "add", the onboarding starter routine) in one atomic,
 * idempotent request. The operation id is made once per call of `mutate`, so a retry of the same
 * user action never adds the habits twice.
 */
export function useCreateFromTemplates() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (items: HabitBatchCreateInput['items']) =>
      api.post<HabitBatchOutcome>('/habits/from-templates', {
        operationId: newOperationId(),
        items,
      }),
    onSuccess: () => refreshHabits(queryClient),
  });
}
