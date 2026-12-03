import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { NotificationNotFoundError } from './notification.service.js';

/**
 * Maps the notifications module's domain errors onto the API error envelope (ADR-0009, ADR-0070).
 * Anything else is returned unchanged.
 */
export function toNotificationApiError(error: unknown): unknown {
  if (error instanceof NotificationNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Notification not found.');
  }
  return error;
}
