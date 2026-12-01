import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import { JournalNotFoundError, JournalWriteError } from './journal.service.js';

/**
 * Maps the journal module's domain errors onto the API error envelope (ADR-0009, ADR-0051).
 * Messages never echo entry content. Anything else is returned unchanged (the global filter
 * answers 500 without detail).
 */
export function toJournalApiError(error: unknown): unknown {
  if (error instanceof JournalNotFoundError) {
    return new ApiException(
      HttpStatus.NOT_FOUND,
      'NOT_FOUND',
      error.what === 'tag' ? 'Tag not found.' : 'Journal entry not found.',
    );
  }
  if (error instanceof JournalWriteError) {
    return new ApiException(HttpStatus.CONFLICT, error.code, error.message, error.details);
  }
  return error;
}
