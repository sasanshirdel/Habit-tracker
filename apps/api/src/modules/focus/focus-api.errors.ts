import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { FocusNotFoundError, FocusWriteError } from './focus.service.js';

const NOT_FOUND_MESSAGES = {
  session: 'Focus session not found.',
  task: 'Task not found.',
  goal: 'Goal not found.',
} as const;

/**
 * Maps the focus module's domain errors onto the API error envelope (ADR-0009, ADR-0049).
 * Anything else is returned unchanged (the global filter answers 500 without detail).
 */
export function toFocusApiError(error: unknown): unknown {
  if (error instanceof FocusNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', NOT_FOUND_MESSAGES[error.what], {
      resource: error.what,
    });
  }
  if (error instanceof FocusWriteError) {
    return new ApiException(HttpStatus.CONFLICT, error.code, error.message, error.details);
  }
  return error;
}
