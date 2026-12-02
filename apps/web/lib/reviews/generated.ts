'use client';

import type { GeneratedReviewKind, GeneratedReviewList } from '@habit/shared-types';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api/api';

/**
 * Data layer of generated weekly and monthly reviews (backlog P6-06, ADR-0060) over
 * `GET /reviews/generated`. Read only: the hourly job builds every review on the server from fixed
 * rules once the period has closed in the user's time zone; the page only shows them.
 */
export const generatedReviewsKey = ['reviews', 'generated'] as const;
export const GENERATED_REVIEW_PAGE_SIZE = 12;

export function useGeneratedReviews(kind: GeneratedReviewKind, enabled = true) {
  return useQuery({
    queryKey: [...generatedReviewsKey, kind] as const,
    queryFn: ({ signal }) =>
      api.get<GeneratedReviewList>('/reviews/generated', {
        query: { kind, limit: GENERATED_REVIEW_PAGE_SIZE },
        signal,
      }),
    enabled,
  });
}
