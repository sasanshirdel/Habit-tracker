import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { GoalChildNotFoundError } from './goal-progress.service.js';
import { GoalCategoryNotFoundError, GoalNotFoundError, GoalWriteError } from './goal.service.js';

/**
 * Maps the goals module's domain errors onto the API error envelope (ADR-0009, ADR-0039).
 * Anything else is returned unchanged (the global filter answers 500 without detail).
 */
export function toGoalsApiError(error: unknown): unknown {
  if (error instanceof GoalNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Goal not found.');
  }
  if (error instanceof GoalChildNotFoundError) {
    return new ApiException(
      HttpStatus.NOT_FOUND,
      'NOT_FOUND',
      error.what === 'milestone' ? 'Milestone not found.' : 'Progress entry not found.',
    );
  }
  if (error instanceof GoalCategoryNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Category not found.');
  }
  if (error instanceof GoalWriteError) {
    if (error.code === 'INVALID_INPUT') {
      return new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_FAILED',
        'Request validation failed.',
        error.details,
      );
    }
    if (error.code === 'DATE_IN_FUTURE') {
      return new ApiException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        error.code,
        error.message,
        error.details,
      );
    }
    return new ApiException(HttpStatus.CONFLICT, error.code, error.message, error.details);
  }
  return error;
}
