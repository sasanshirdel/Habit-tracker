'use client';

import {
  OPERATION_ID_HEADER,
  type Capture,
  type CaptureConversion,
  type CaptureList,
} from '@habit/shared-types';
import type { CaptureConvertInput } from '@habit/shared-validation';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/api';
import { sendOrQueue } from '@/lib/offline/client';

/**
 * Data layer of quick capture (backlog P5-04, ADR-0052) over `/captures`. UX only: the API scopes
 * every read to the owner and validates. Capture text is never sent anywhere else.
 */

export const capturesKey = ['captures'] as const;
const inboxKey = ['captures', 'inbox'] as const;
const countKey = ['captures', 'count'] as const;
export const CAPTURE_PAGE_SIZE = 50;

export function useInbox(enabled = true) {
  return useInfiniteQuery({
    queryKey: inboxKey,
    queryFn: ({ pageParam, signal }) =>
      api.get<CaptureList>('/captures', {
        query: {
          status: 'inbox',
          limit: CAPTURE_PAGE_SIZE,
          ...(pageParam ? { cursor: pageParam } : {}),
        },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.page.nextCursor ?? undefined,
    enabled,
  });
}

/** How many captures wait in the inbox (a one-item read). */
export function useInboxCount(enabled = true) {
  return useQuery({
    queryKey: countKey,
    queryFn: ({ signal }) =>
      api
        .get<CaptureList>('/captures', { query: { status: 'inbox', limit: 1 }, signal })
        .then((list) => list.inboxCount),
    enabled,
  });
}

function useInvalidate() {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: capturesKey });
}

export function useCreateCapture() {
  const invalidate = useInvalidate();
  return useMutation({
    // Offline (or no response): queued and replayed later (P8-02, ADR-0068); `null` = queued.
    mutationFn: (text: string) => {
      const operationId = globalThis.crypto.randomUUID();
      return sendOrQueue(
        () =>
          api.post<Capture>(
            '/captures',
            { text },
            { headers: { [OPERATION_ID_HEADER]: operationId } },
          ),
        'capture.create',
        { text },
        operationId,
      );
    },
    networkMode: 'always',
    onSuccess: (result) => {
      if (result !== null) void invalidate();
    },
  });
}

export function useUpdateCapture() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: ({ id, text, version }: { id: string; text: string; version: number }) =>
      api.patch<Capture>(`/captures/${id}`, { text, expectedVersion: version }),
    onSettled: () => void invalidate(),
  });
}

export function useConvertCapture() {
  const invalidate = useInvalidate();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, version, ...body }: CaptureConvertInput & { id: string; version: number }) =>
      api.post<CaptureConversion>(`/captures/${id}/convert`, { ...body, expectedVersion: version }),
    onSettled: (result) => {
      void invalidate();
      if (result) {
        void queryClient.invalidateQueries({
          queryKey: result.kind === 'task' ? ['tasks'] : ['journal'],
        });
      }
    },
  });
}

export function useDiscardCapture() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (capture: Pick<Capture, 'id' | 'version'>) =>
      api.post<Capture>(`/captures/${capture.id}/discard`, { expectedVersion: capture.version }),
    onSettled: () => void invalidate(),
  });
}

export function useRestoreCapture() {
  const invalidate = useInvalidate();
  return useMutation({
    mutationFn: (capture: Pick<Capture, 'id' | 'version'>) =>
      api.post<Capture>(`/captures/${capture.id}/restore`, { expectedVersion: capture.version }),
    onSettled: () => void invalidate(),
  });
}
