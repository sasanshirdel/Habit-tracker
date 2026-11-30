import { HttpStatus } from '@nestjs/common';
import {
  API_ERROR_CODES,
  PLANNER_BLOCK_KINDS,
  REVIEW_KINDS,
  REVIEW_LIMITS,
  type Review,
  type ReviewList,
  type ReviewMetrics,
  type ReviewPreview,
} from '@habit/shared-types';
import { REVIEW_BLOCK_KINDS, REVIEW_KINDS as ENGINE_REVIEW_KINDS } from '@habit/habit-engine';
import {
  REVIEW_KIND_VALUES,
  REVIEW_VALIDATION_LIMITS,
  reviewListQuerySchema,
  reviewPreviewQuerySchema,
  reviewSaveSchema,
} from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import { toReviewApiError } from './reviews-api.errors.js';
import {
  reviewListSchema,
  reviewMetricsSchema,
  reviewPreviewSchema,
  reviewSchema,
} from './reviews.schemas.js';
import { ReviewNotFoundError, ReviewWriteError } from './reviews.service.js';

describe('reviews (P4-09, ADR-0047)', () => {
  it('response schemas mirror @habit/shared-types; value lists and caps agree', () => {
    expectTypeOf<z.output<typeof reviewSchema>>().toEqualTypeOf<Review>();
    expectTypeOf<z.output<typeof reviewMetricsSchema>>().toEqualTypeOf<ReviewMetrics>();
    expectTypeOf<z.output<typeof reviewPreviewSchema>>().toEqualTypeOf<ReviewPreview>();
    expectTypeOf<z.output<typeof reviewListSchema>>().toEqualTypeOf<ReviewList>();
    expect([...REVIEW_KIND_VALUES]).toEqual([...REVIEW_KINDS]);
    expect([...ENGINE_REVIEW_KINDS]).toEqual([...REVIEW_KINDS]);
    expect([...REVIEW_BLOCK_KINDS]).toEqual([...PLANNER_BLOCK_KINDS]);
    expect(REVIEW_VALIDATION_LIMITS).toEqual(REVIEW_LIMITS);
  });

  it('validates saves: answers capped and normalised, rating 1..5', () => {
    const base = { kind: 'daily', date: '2030-01-07' };
    expect(reviewSaveSchema.parse({ ...base, wentWell: '  ' }).wentWell).toBeNull();
    expect(reviewSaveSchema.parse({ ...base, lessons: 'a\r\nb' }).lessons).toBe('a\nb');
    expect(reviewSaveSchema.safeParse({ ...base, nextFocus: 'x'.repeat(2001) }).success).toBe(
      false,
    );
    expect(reviewSaveSchema.safeParse({ ...base, rating: 0 }).success).toBe(false);
    expect(reviewSaveSchema.safeParse({ ...base, rating: 6 }).success).toBe(false);
    expect(reviewSaveSchema.safeParse({ ...base, rating: null }).success).toBe(true);
    expect(reviewSaveSchema.safeParse({ ...base, kind: 'monthly' }).success).toBe(false);
    expect(reviewSaveSchema.safeParse({ ...base, extra: 1 }).success).toBe(false);
    expect(reviewSaveSchema.safeParse({ kind: 'daily' }).success).toBe(false);
  });

  it('validates queries', () => {
    expect(reviewPreviewQuerySchema.safeParse({ kind: 'weekly' }).success).toBe(true);
    expect(reviewPreviewQuerySchema.safeParse({ kind: 'weekly', date: 'x' }).success).toBe(false);
    expect(reviewListQuerySchema.parse({}).limit).toBe(20);
    expect(reviewListQuerySchema.safeParse({ limit: '51' }).success).toBe(false);
  });

  it('maps domain errors onto codes the web localises', () => {
    const notFound = toReviewApiError(new ReviewNotFoundError()) as ApiException;
    expect(notFound.getStatus()).toBe(HttpStatus.NOT_FOUND);
    const stale = toReviewApiError(
      new ReviewWriteError('VERSION_CONFLICT', 'stale', { currentVersion: 3 }),
    ) as ApiException;
    expect(stale.getStatus()).toBe(HttpStatus.CONFLICT);
    for (const code of ['NOT_FOUND', 'VERSION_CONFLICT', 'CONFLICT']) {
      expect(API_ERROR_CODES).toContain(code);
    }
    const other = new Error('x');
    expect(toReviewApiError(other)).toBe(other);
  });
});
