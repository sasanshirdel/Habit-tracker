import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { ReviewNotFoundError, ReviewWriteError } from './reviews.service.js';

/**
 * Maps the reviews module's domain errors onto the API error envelope (ADR-0009, ADR-0047).
 * Anything else is returned unchanged (the global filter answers 500 without detail).
 */
export function toReviewApiError(error: unknown): unknown {
  if (error instanceof ReviewNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Review not found.');
  }
  if (error instanceof ReviewWriteError) {
    return new ApiException(HttpStatus.CONFLICT, error.code, error.message, error.details);
  }
  return error;
}
