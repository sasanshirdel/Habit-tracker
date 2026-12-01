import { HttpStatus } from '@nestjs/common';
import { WELLBEING_LIMITS } from '@habit/shared-types';
import { ApiException } from '../../common/errors/api-exception.js';
import {
  WellbeingDailyLimitError,
  WellbeingDisabledError,
  WellbeingNotFoundError,
} from './wellbeing.service.js';

/**
 * Maps the wellbeing module's domain errors onto the API error envelope (ADR-0009, ADR-0053).
 * Messages never echo values or notes. Anything else is returned unchanged.
 */
export function toWellbeingApiError(error: unknown): unknown {
  if (error instanceof WellbeingNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Record not found.');
  }
  if (error instanceof WellbeingDisabledError) {
    return new ApiException(
      HttpStatus.FORBIDDEN,
      'FORBIDDEN',
      'Wellbeing tracking is off. Turn it on in settings first.',
      { reason: 'wellbeing_disabled' },
    );
  }
  if (error instanceof WellbeingDailyLimitError) {
    return new ApiException(
      HttpStatus.CONFLICT,
      'CONFLICT',
      `A day keeps at most ${WELLBEING_LIMITS.recordsPerDayMax} check-ins.`,
      { reason: 'daily_limit', limit: WELLBEING_LIMITS.recordsPerDayMax },
    );
  }
  return error;
}
