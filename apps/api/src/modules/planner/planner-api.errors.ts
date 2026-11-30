import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { PlannerNotFoundError, PlannerWriteError } from './planner.service.js';

/**
 * Maps the planner module's domain errors onto the API error envelope (ADR-0009, ADR-0045).
 * Anything else is returned unchanged (the global filter answers 500 without detail).
 */
export function toPlannerApiError(error: unknown): unknown {
  if (error instanceof PlannerNotFoundError) {
    return new ApiException(
      HttpStatus.NOT_FOUND,
      'NOT_FOUND',
      error.what === 'task' ? 'Task not found.' : 'Block not found.',
    );
  }
  if (error instanceof PlannerWriteError) {
    if (error.code === 'INVALID_INPUT') {
      return new ApiException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_FAILED',
        'Request validation failed.',
        error.details,
      );
    }
    return new ApiException(HttpStatus.CONFLICT, error.code, error.message, error.details);
  }
  return error;
}
