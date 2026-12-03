import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import {
  PushSubscriptionInvalidError,
  PushSubscriptionNotFoundError,
  PushUnavailableError,
} from './push-subscription.service.js';

/** Maps the Web Push domain errors onto the API error envelope (ADR-0009, ADR-0071). */
export function toPushApiError(error: unknown): unknown {
  if (error instanceof PushSubscriptionNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Push subscription not found.');
  }
  if (error instanceof PushUnavailableError) {
    return new ApiException(
      HttpStatus.SERVICE_UNAVAILABLE,
      'SERVICE_UNAVAILABLE',
      'Web Push is not available.',
    );
  }
  if (error instanceof PushSubscriptionInvalidError) {
    return new ApiException(
      HttpStatus.BAD_REQUEST,
      'VALIDATION_FAILED',
      'Invalid push subscription.',
      {
        issues: [
          {
            field: `body.${error.field}`,
            code: error.field === 'endpoint' ? 'push_service_not_allowed' : 'invalid_key',
            message:
              error.field === 'endpoint'
                ? 'Not an https endpoint of a known push service.'
                : 'Not a P-256 public key.',
          },
        ],
      },
    );
  }
  return error;
}
