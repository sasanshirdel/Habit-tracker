'use client';

import { clockOffsetMs } from '@habit/habit-engine';
import type { FocusSessionList, FocusSettings, FocusState } from '@habit/shared-types';
import type { FocusSettingsSaveInput, FocusStartInput } from '@habit/shared-validation';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of the focus timer (backlog P5-01, ADR-0049) over `/focus`. The server owns every
 * timestamp and every recorded second; the browser only draws the countdown from the stored
 * timestamps and its clock corrected by the measured offset (`clockOffsetMs`).
 */

export const focusKey = ['focus'] as const;
const stateKey = ['focus', 'state'] as const;
const historyKey = ['focus', 'history'] as const;
export const FOCUS_HISTORY_PAGE = 10;

/** The timer state plus how far the server clock is ahead of this browser's. */
export interface FocusSnapshot {
  state: FocusState;
  offsetMs: number;
}

async function timed(request: () => Promise<FocusState>): Promise<FocusSnapshot> {
  const sentAt = Date.now();
  const state = await request();
  return { state, offsetMs: clockOffsetMs(Date.parse(state.serverNow), sentAt, Date.now()) };
}

export function useFocusState() {
  return useQuery({
    queryKey: stateKey,
    queryFn: ({ signal }) => timed(() => api.get<FocusState>('/focus/state', { signal })),
    refetchOnWindowFocus: true,
  });
}

export type FocusAction = 'pause' | 'resume' | 'complete' | 'abandon' | 'extend';

/** Start, pause, resume, extend, finish or abandon; every answer is the whole timer state. */
export function useFocusCommand() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (
      command:
        | { type: 'start'; body: FocusStartInput }
        | {
            type: FocusAction;
            id: string;
            version?: number;
            minutes?: number;
            note?: string | null;
          },
    ) =>
      timed(() => {
        if (command.type === 'start') return api.post<FocusState>('/focus/sessions', command.body);
        const body: Record<string, unknown> = {};
        if (command.version !== undefined) body.expectedVersion = command.version;
        if (command.type === 'extend') body.minutes = command.minutes;
        if (command.type === 'complete' && command.note !== undefined) body.note = command.note;
        return api.post<FocusState>(`/focus/sessions/${command.id}/${command.type}`, body);
      }),
    onSuccess: (snapshot) => {
      queryClient.setQueryData(stateKey, snapshot);
      void queryClient.invalidateQueries({ queryKey: historyKey });
    },
    onError: () => void queryClient.invalidateQueries({ queryKey: stateKey }),
  });
}

export function useSaveFocusSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: FocusSettingsSaveInput) => api.put<FocusSettings>('/focus/settings', body),
    onSettled: () => queryClient.invalidateQueries({ queryKey: stateKey }),
  });
}

export function useFocusHistory() {
  return useInfiniteQuery({
    queryKey: historyKey,
    queryFn: ({ pageParam, signal }) =>
      api.get<FocusSessionList>('/focus/sessions', {
        query: { limit: FOCUS_HISTORY_PAGE, ...(pageParam ? { cursor: pageParam } : {}) },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
}
