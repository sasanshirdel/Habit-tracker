import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { CaptureNotFoundError, CaptureWriteError } from './capture.service.js';

/**
 * Maps the captures module's domain errors onto the API error envelope (ADR-0009, ADR-0052).
 * Messages never echo capture text. Anything else (a task or journal error raised during a
 * conversion included) is returned unchanged for the next mapper or the global filter.
 */
export function toCaptureApiError(error: unknown): unknown {
  if (error instanceof CaptureNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Capture not found.');
  }
  if (error instanceof CaptureWriteError) {
    return new ApiException(HttpStatus.CONFLICT, error.code, error.message, error.details);
  }
  return error;
}
