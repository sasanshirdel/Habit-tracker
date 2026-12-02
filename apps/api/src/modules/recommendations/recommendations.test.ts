import { HttpStatus } from '@nestjs/common';
import {
  RECOMMENDATION_FEEDBACK_REASONS,
  RECOMMENDATION_LIMITS,
  RECOMMENDATION_OUTCOMES,
  RECOMMENDATION_STATUSES,
  type Recommendation,
  type RecommendationList,
  type RecommendationSyncResult,
} from '@habit/shared-types';
import {
  RECOMMENDATION_FEEDBACK_REASON_VALUES,
  RECOMMENDATION_OUTCOME_VALUES,
  RECOMMENDATION_STATUS_VALUES,
  RECOMMENDATION_VALIDATION_LIMITS,
} from '@habit/shared-validation';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { z } from 'zod';
import { ApiException } from '../../common/errors/api-exception.js';
import { toRecommendationApiError } from './recommendations-api.errors.js';
import {
  recommendationListSchema,
  recommendationSchema,
  recommendationSyncSchema,
} from './recommendations.schemas.js';
import {
  RecommendationNotFoundError,
  RecommendationWriteError,
} from './recommendations.service.js';

describe('recommendations (P6-04, ADR-0058)', () => {
  it('response schemas mirror @habit/shared-types; the shared values agree', () => {
    expectTypeOf<z.output<typeof recommendationSchema>>().toExtend<Recommendation>();
    expectTypeOf<Recommendation>().toExtend<z.output<typeof recommendationSchema>>();
    expectTypeOf<z.output<typeof recommendationListSchema>>().toExtend<RecommendationList>();
    expectTypeOf<
      z.output<typeof recommendationSyncSchema>
    >().toEqualTypeOf<RecommendationSyncResult>();
    expect([...RECOMMENDATION_STATUS_VALUES]).toEqual([...RECOMMENDATION_STATUSES]);
    expect([...RECOMMENDATION_FEEDBACK_REASON_VALUES]).toEqual([
      ...RECOMMENDATION_FEEDBACK_REASONS,
    ]);
    expect([...RECOMMENDATION_OUTCOME_VALUES]).toEqual([...RECOMMENDATION_OUTCOMES]);
    for (const [key, value] of Object.entries(RECOMMENDATION_VALIDATION_LIMITS)) {
      expect(RECOMMENDATION_LIMITS[key as keyof typeof RECOMMENDATION_LIMITS]).toBe(value);
    }
  });

  it('maps domain errors to the API envelope', () => {
    const notFound = toRecommendationApiError(new RecommendationNotFoundError()) as ApiException;
    expect(notFound).toBeInstanceOf(ApiException);
    expect(notFound.getStatus()).toBe(HttpStatus.NOT_FOUND);
    const conflict = toRecommendationApiError(
      new RecommendationWriteError('CONFLICT', 'no', { reason: 'invalid_transition' }),
    ) as ApiException;
    expect(conflict.getStatus()).toBe(HttpStatus.CONFLICT);
    const other = new Error('x');
    expect(toRecommendationApiError(other)).toBe(other);
  });
});
