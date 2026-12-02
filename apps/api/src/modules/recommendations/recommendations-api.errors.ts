import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import {
  RecommendationNotFoundError,
  RecommendationWriteError,
} from './recommendations.service.js';

/**
 * Maps the recommendations module's domain errors onto the API error envelope (ADR-0009,
 * ADR-0058). Messages never echo feedback notes. Anything else is returned unchanged.
 */
export function toRecommendationApiError(error: unknown): unknown {
  if (error instanceof RecommendationNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Recommendation not found.');
  }
  if (error instanceof RecommendationWriteError) {
    return new ApiException(HttpStatus.CONFLICT, error.code, error.message, error.details);
  }
  return error;
}
