'use client';

import type { Review, ReviewKind, ReviewList, ReviewPreview } from '@habit/shared-types';
import type { ReviewSaveInput } from '@habit/shared-validation';
import {
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of reviews (backlog P4-09, ADR-0047) over `/reviews`. UX only: the API scopes,
 * validates and computes every number (the pure engine `reviewMetrics`).
 */

export const reviewsKey = ['reviews'] as const;
const previewKey = ['reviews', 'preview'] as const;
const listKey = ['reviews', 'list'] as const;
export const REVIEW_PAGE_SIZE = 10;

export function useReviewPreview(kind: ReviewKind, date: string, enabled = true) {
  return useQuery({
    queryKey: [...previewKey, kind, date] as const,
    queryFn: ({ signal }) =>
      api.get<ReviewPreview>('/reviews/preview', { query: { kind, date }, signal }),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useReviewHistory() {
  return useInfiniteQuery({
    queryKey: listKey,
    queryFn: ({ pageParam, signal }) =>
      api.get<ReviewList>('/reviews', {
        query: { limit: REVIEW_PAGE_SIZE, ...(pageParam ? { before: pageParam } : {}) },
        signal,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextBefore ?? undefined,
  });
}

/** Saves (autosave) the review of a period; the history refreshes, the preview takes the answer. */
export function useSaveReview() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ReviewSaveInput) => api.put<Review>('/reviews', body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: listKey }),
  });
}

export function useCompleteReview() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (review: Pick<Review, 'id' | 'version'>) =>
      api.post<Review>(`/reviews/${review.id}/complete`, { expectedVersion: review.version }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: reviewsKey }),
  });
}

export function useDeleteReview() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (review: Pick<Review, 'id' | 'version'>) =>
      api.delete<void>(`/reviews/${review.id}`, { query: { expectedVersion: review.version } }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: reviewsKey }),
  });
}
