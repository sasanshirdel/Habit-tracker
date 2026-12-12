import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { EXPERIMENT_LIMITS, type Experiment, type ExperimentList } from '@habit/shared-types';
import type {
  ExperimentCreateRequest,
  ExperimentListQuery,
  ExperimentUpdateRequest,
  ExperimentVersionRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { toExperimentApiError } from './experiments-api.errors.js';
import {
  experimentConflictErrorSchema,
  experimentCreateBodySchema,
  experimentIdParamSchema,
  experimentListParamsSchema,
  experimentListSchema,
  experimentNotFoundErrorSchema,
  experimentSchema,
  experimentUpdateBodySchema,
  experimentVersionBodySchema,
} from './experiments.schemas.js';
import { ExperimentService } from './experiments.service.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Private: another user’s experiment answers 404 exactly like a missing one.';

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toExperimentApiError(error);
  }
}

const NOT_FOUND = { description: 'Not one of yours.', schema: experimentNotFoundErrorSchema };
const CONFLICT = { description: 'Conflict.', schema: experimentConflictErrorSchema };
const BAD = { description: 'Malformed input.', schema: validationFailedErrorSchema };
const ONE = { description: 'The experiment.', schema: experimentSchema };

/**
 * Experiments API (backlog P6-05, ADR-0059) under `/api/v1/experiments`. No `@Public`, so the
 * global `AuthGuard` requires a session and, for writes, the CSRF token; every query is
 * owner-scoped. GETs never write; the stored state moves by the hourly job, `…/evaluate`, `…/cancel`
 * and at creation.
 */
@ApiTag('Experiments', 'Try one change for a few weeks and compare a metric before and during.')
@RequiresModule('recommendations')
@Controller('experiments')
export class ExperimentsController {
  constructor(private readonly experiments: ExperimentService) {}

  @ApiDoc({
    operationId: 'listExperiments',
    summary: 'Your experiments',
    description:
      '`status`: one or more stored states, comma-separated (default: all). Newest first; ' +
      `\`limit\` 1..${EXPERIMENT_LIMITS.listMax} (default ${EXPERIMENT_LIMITS.listDefault}), \`cursor\` from \`page.nextCursor\`. ` +
      `Running ones carry their value so far (provisional). Never writes. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'A page of experiments.', schema: experimentListSchema },
      400: BAD,
    },
  })
  @Get()
  list(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(experimentListParamsSchema)) query: ExperimentListQuery,
  ): Promise<ExperimentList> {
    return mapped(() => this.experiments.list(user.userId, query));
  }

  @ApiDoc({
    operationId: 'createExperiment',
    summary: 'Start an experiment',
    description:
      'From an accepted recommendation (it moves to `experimenting`) or on its own. At most ' +
      `${EXPERIMENT_LIMITS.maxActive} planned or running at once and ${EXPERIMENT_LIMITS.maxRows} in all. ${PROTECTED_NOTE}`,
    responses: {
      201: { description: 'The new experiment.', schema: experimentSchema },
      400: BAD,
      404: NOT_FOUND,
      409: CONFLICT,
    },
  })
  @Post()
  create(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(experimentCreateBodySchema)) body: ExperimentCreateRequest,
  ): Promise<Experiment> {
    return mapped(() => this.experiments.create(user.userId, body));
  }

  @ApiDoc({
    operationId: 'getExperiment',
    summary: 'One experiment',
    description: `Never writes. ${PROTECTED_NOTE}`,
    responses: { 200: ONE, 400: BAD, 404: NOT_FOUND },
  })
  @Get(':experimentId')
  get(
    @CurrentUser() user: RequestPrincipal,
    @Param('experimentId', new ZodValidationPipe(experimentIdParamSchema)) id: string,
  ): Promise<Experiment> {
    return mapped(() => this.experiments.get(user.userId, id));
  }

  @ApiDoc({
    operationId: 'updateExperiment',
    summary: 'Change an experiment',
    description: `Texts and the conclusion; dates and rule only while planned. ${PROTECTED_NOTE}`,
    responses: { 200: ONE, 400: BAD, 404: NOT_FOUND, 409: CONFLICT },
  })
  @Patch(':experimentId')
  update(
    @CurrentUser() user: RequestPrincipal,
    @Param('experimentId', new ZodValidationPipe(experimentIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(experimentUpdateBodySchema)) body: ExperimentUpdateRequest,
  ): Promise<Experiment> {
    return mapped(() => this.experiments.update(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'cancelExperiment',
    summary: 'Cancel an experiment',
    description:
      'A planned or running experiment stops without an evaluation; the recommendation it ' +
      `came from goes back to \`accepted\`. ${PROTECTED_NOTE}`,
    responses: { 200: ONE, 400: BAD, 404: NOT_FOUND, 409: CONFLICT },
  })
  @Post(':experimentId/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(
    @CurrentUser() user: RequestPrincipal,
    @Param('experimentId', new ZodValidationPipe(experimentIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(experimentVersionBodySchema)) body: ExperimentVersionRequest,
  ): Promise<Experiment> {
    return mapped(() => this.experiments.cancel(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'evaluateExperiment',
    summary: 'Evaluate an experiment whose window has closed',
    description:
      'What the hourly job does, now: measures the baseline and the experiment window and ' +
      'stores the outcome (`helped`, `no_change`, `unclear`); the recommendation it came from ' +
      'moves to `evaluated`. 409 `window_open` before the window has closed. ' +
      `${PROTECTED_NOTE}`,
    responses: { 200: ONE, 400: BAD, 404: NOT_FOUND, 409: CONFLICT },
  })
  @Post(':experimentId/evaluate')
  @HttpCode(HttpStatus.OK)
  evaluate(
    @CurrentUser() user: RequestPrincipal,
    @Param('experimentId', new ZodValidationPipe(experimentIdParamSchema)) id: string,
    @Body(new ZodValidationPipe(experimentVersionBodySchema)) body: ExperimentVersionRequest,
  ): Promise<Experiment> {
    return mapped(() => this.experiments.evaluate(user.userId, id, body));
  }
}
