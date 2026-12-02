import { HttpStatus } from '@nestjs/common';
import {
  GENERATED_REVIEW_KINDS,
  GENERATED_REVIEW_LIMITS,
  type GeneratedReview,
  type GeneratedReviewList,
  type GeneratedReviewPayload,
} from '@habit/shared-types';
import {
  GENERATED_REVIEW_KIND_VALUES,
  GENERATED_REVIEW_VALIDATION_LIMITS,
} from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import { toGeneratedReviewApiError } from './generated-reviews.controller.js';
import { REVIEWS_GENERATE_SCHEDULE } from './generated-reviews-jobs.js';
import {
  generatedReviewListSchema,
  generatedReviewPayloadSchema,
  generatedReviewSchema,
} from './generated-reviews.schemas.js';
import {
  GENERATED_REVIEW_POLICY,
  GeneratedReviewNotFoundError,
} from './generated-reviews.service.js';

describe('generated reviews (P6-06, ADR-0060)', () => {
  it('response schemas mirror @habit/shared-types; value lists and caps agree', () => {
    expectTypeOf<z.output<typeof generatedReviewSchema>>().toEqualTypeOf<GeneratedReview>();
    expectTypeOf<
      z.output<typeof generatedReviewPayloadSchema>
    >().toEqualTypeOf<GeneratedReviewPayload>();
    expectTypeOf<z.output<typeof generatedReviewListSchema>>().toEqualTypeOf<GeneratedReviewList>();
    expect([...GENERATED_REVIEW_KIND_VALUES]).toEqual([...GENERATED_REVIEW_KINDS]);
    expect(GENERATED_REVIEW_VALIDATION_LIMITS).toEqual({
      listDefault: GENERATED_REVIEW_LIMITS.listDefault,
      listMax: GENERATED_REVIEW_LIMITS.listMax,
    });
  });

  it('job: hourly at minute 40, due at local 00:30, bounded catch-up and retention', () => {
    expect(REVIEWS_GENERATE_SCHEDULE).toMatchObject({
      id: 'reviews.generate-hourly',
      cron: '40 * * * *',
    });
    expect(GENERATED_REVIEW_POLICY).toMatchObject({
      dueAt: '00:30',
      catchUp: { weekly: 4, monthly: 2 },
      keep: { weekly: 104, monthly: 36 },
    });
  });

  it('maps not found to 404 and leaves other errors alone', () => {
    const mapped = toGeneratedReviewApiError(new GeneratedReviewNotFoundError());
    expect(mapped).toBeInstanceOf(ApiException);
    expect((mapped as ApiException).getStatus()).toBe(HttpStatus.NOT_FOUND);
    const other = new Error('x');
    expect(toGeneratedReviewApiError(other)).toBe(other);
  });
});
