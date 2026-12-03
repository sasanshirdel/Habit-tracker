'use client';

import type {
  AppNotification,
  NotificationList,
  NotificationPreferences,
  NotificationUnreadCount,
} from '@habit/shared-types';
import type { NotificationPreferencesSaveInput } from '@habit/shared-validation';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of the in-app notification centre (backlog P8-04, ADR-0070) over `/notifications`
 * and `/notification-preferences`. The header bell polls the unread count (every minute and when
 * the window regains focus; no websockets). UX only: the API scopes every read and write to the
 * signed-in user.
 */

export const notificationsKey = ['notifications'] as const;
const unreadKey = ['notifications', 'unread-count'] as const;
const preferencesKey = ['notification-preferences'] as const;

/** How often the bell re-reads the unread count while the page is open. */
export const UNREAD_POLL_MS = 60_000;

export function useUnreadCount(enabled: boolean) {
  return useQuery({
    queryKey: unreadKey,
    queryFn: ({ signal }) =>
      api.get<NotificationUnreadCount>('/notifications/unread-count', { signal }),
    enabled,
    refetchInterval: enabled ? UNREAD_POLL_MS : false,
    refetchOnWindowFocus: true,
  });
}

export function useNotifications(unreadOnly: boolean, limit = 20) {
  return useInfiniteQuery({
    queryKey: ['notifications', 'list', unreadOnly, limit],
    queryFn: ({ signal, pageParam }) =>
      api.get<NotificationList>('/notifications', {
        query: {
          limit: String(limit),
          ...(unreadOnly ? { unread: 'true' } : {}),
          ...(pageParam === undefined ? {} : { cursor: pageParam }),
        },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.page.nextCursor ?? undefined,
  });
}

function useInvalidate() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: notificationsKey });
}

export function useMarkRead() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (id: string) => api.post<AppNotification>(`/notifications/${id}/read`),
    onSettled: () => void invalidate(),
  });
}

export function useMarkAllRead() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: () => api.post<{ updated: number }>('/notifications/read-all'),
    onSettled: () => void invalidate(),
  });
}

export function useDismissNotification() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (id: string) => api.delete<void>(`/notifications/${id}`),
    onSettled: () => void invalidate(),
  });
}

export function useNotificationPreferences() {
  return useQuery({
    queryKey: preferencesKey,
    queryFn: ({ signal }) =>
      api.get<NotificationPreferences>('/notification-preferences', { signal }),
  });
}

export function useSaveNotificationPreferences() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: NotificationPreferencesSaveInput) =>
      api.put<NotificationPreferences>('/notification-preferences', body),
    // Optimistic: a ticked box shows its new state at once and goes back if the save fails.
    onMutate: async (body) => {
      await queryClient.cancelQueries({ queryKey: preferencesKey });
      const previous = queryClient.getQueryData<NotificationPreferences>(preferencesKey);
      if (previous) {
        queryClient.setQueryData<NotificationPreferences>(preferencesKey, {
          ...previous,
          categories: {
            ...previous.categories,
            ...(body.categories as Partial<NotificationPreferences['categories']>),
          },
          quietHours: body.quietHours ?? previous.quietHours,
        });
      }
      return { previous };
    },
    onError: (_error, _body, context) => {
      if (context?.previous) queryClient.setQueryData(preferencesKey, context.previous);
    },
    onSuccess: (prefs) => queryClient.setQueryData(preferencesKey, prefs),
  });
}
