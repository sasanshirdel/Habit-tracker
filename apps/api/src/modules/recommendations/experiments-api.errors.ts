import { HttpStatus } from '@nestjs/common';
import { ApiException } from '../../common/errors/api-exception.js';
import {
  toValidationIssues,
  validationFailed,
} from '../../common/validation/zod-validation.pipe.js';
import {
  ExperimentInvalidPlanError,
  ExperimentNotFoundError,
  ExperimentWriteError,
} from './experiments.service.js';

/**
 * Maps the experiments' domain errors onto the API error envelope (ADR-0009, ADR-0059). Messages
 * never echo the user's texts. Anything else is returned unchanged.
 */
export function toExperimentApiError(error: unknown): unknown {
  if (error instanceof ExperimentNotFoundError) {
    return new ApiException(
      HttpStatus.NOT_FOUND,
      'NOT_FOUND',
      error.what === 'recommendation' ? 'Recommendation not found.' : 'Experiment not found.',
    );
  }
  if (error instanceof ExperimentWriteError) {
    return new ApiException(HttpStatus.CONFLICT, error.code, error.message, error.details);
  }
  if (error instanceof ExperimentInvalidPlanError) {
    return validationFailed(toValidationIssues(error.issues, 'body'));
  }
  return error;
}
