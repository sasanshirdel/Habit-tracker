import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { GoalLinkError } from '../habits/index.js';
import { TaskNotFoundError, TaskWriteError } from './task.service.js';

const NOT_FOUND_MESSAGES: Record<TaskNotFoundError['what'], string> = {
  task: 'Task not found.',
  parent: 'Parent task not found.',
  category: 'Category not found.',
  checklist_item: 'Checklist item not found.',
  tag: 'Tag not found.',
};

/**
 * Maps the tasks module's domain errors onto the API error envelope (ADR-0009, ADR-0040).
 * Anything else is returned unchanged (the global filter answers 500 without detail).
 */
export function toTasksApiError(error: unknown): unknown {
  if (error instanceof TaskNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', NOT_FOUND_MESSAGES[error.what]);
  }
  if (error instanceof GoalLinkError) {
    return error.reason === 'archived'
      ? new ApiException(HttpStatus.CONFLICT, 'GOAL_ARCHIVED', 'The goal is archived.')
      : new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Goal not found.');
  }
  if (error instanceof TaskWriteError) {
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
