import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  PLANNER_LIMITS,
  type PlannerAvailability,
  type PlannerBlock,
  type PlannerSuggestions,
  type PlannerSuggestionsApplied,
  type PlannerView,
} from '@habit/shared-types';
import type {
  PlannerAvailabilityUpdateRequest,
  PlannerBlockCreateRequest,
  PlannerBlockUpdateRequest,
  PlannerExpectedVersionQuery,
  PlannerRangeQuery,
  PlannerSuggestionsApplyRequest,
  PlannerSuggestionsQuery,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { toPlannerApiError } from './planner-api.errors.js';
import {
  blockIdParamSchema,
  plannerAvailabilityBodySchema,
  plannerAvailabilitySchema,
  plannerBlockCreateBodySchema,
  plannerBlockSchema,
  plannerBlockUpdateBodySchema,
  plannerConflictErrorSchema,
  plannerExpectedVersionParamsSchema,
  plannerNotFoundErrorSchema,
  plannerRangeParamsSchema,
  plannerSuggestionConflictErrorSchema,
  plannerSuggestionsAppliedSchema,
  plannerSuggestionsApplyBodySchema,
  plannerSuggestionsParamsSchema,
  plannerSuggestionsSchema,
  plannerViewSchema,
} from './planner.schemas.js';
import { PlannerService } from './planner.service.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Another user’s block or task answers 404 exactly like a missing one.';

const notFound = {
  description: 'No such block (or task) of yours.',
  schema: plannerNotFoundErrorSchema,
};
const conflict = { description: 'Conflict.', schema: plannerConflictErrorSchema };
const invalid = {
  description: 'Malformed input or broken rules.',
  schema: validationFailedErrorSchema,
};
const one = (description: string) => ({ description, schema: plannerBlockSchema });

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toPlannerApiError(error);
  }
}

const blockId = () => Param('blockId', new ZodValidationPipe(blockIdParamSchema));

/**
 * Planner API (backlog P4-07, ADR-0045) under `/api/v1/planner`. No `@Public`, so the global
 * `AuthGuard` requires a session and, for writes, the CSRF token; every query is owner-scoped.
 */
@ApiTag('Planner', 'Plan your days and weeks with time blocks, available hours and conflicts.')
@RequiresModule('planner')
@Controller('planner')
export class PlannerController {
  constructor(private readonly planner: PlannerService) {}

  @ApiDoc({
    operationId: 'getPlanner',
    summary: 'Your plan for a range of days',
    description:
      `\`from\`..\`to\` (inclusive local dates, at most ${PLANNER_LIMITS.rangeMaxDays} days): ` +
      'each day’s available, planned and free minutes, the blocks, your available hours and the ' +
      `conflicts (flagged, never refused). ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The plan.', schema: plannerViewSchema },
      400: { description: 'Malformed range.', schema: validationFailedErrorSchema },
    },
  })
  @Get()
  view(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(plannerRangeParamsSchema)) query: PlannerRangeQuery,
  ): Promise<PlannerView> {
    return mapped(() => this.planner.view(user.userId, query));
  }

  @ApiDoc({
    operationId: 'createPlannerBlock',
    summary: 'Plan a block',
    description: `Creates a time block (a task, focus time, a break or an event). ${PROTECTED_NOTE}`,
    responses: { 201: one('The new block.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.CREATED)
  @Post('blocks')
  create(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(plannerBlockCreateBodySchema)) body: PlannerBlockCreateRequest,
  ): Promise<PlannerBlock> {
    return mapped(() => this.planner.createBlock(user.userId, body));
  }

  @ApiDoc({
    operationId: 'updatePlannerBlock',
    summary: 'Move, resize or edit a block',
    description: `Moves (date and times), resizes or edits a block. ${PROTECTED_NOTE}`,
    responses: {
      200: one('The block after the change.'),
      400: invalid,
      404: notFound,
      409: conflict,
    },
  })
  @Patch('blocks/:blockId')
  update(
    @CurrentUser() user: RequestPrincipal,
    @blockId() id: string,
    @Body(new ZodValidationPipe(plannerBlockUpdateBodySchema)) body: PlannerBlockUpdateRequest,
  ): Promise<PlannerBlock> {
    return mapped(() => this.planner.updateBlock(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'deletePlannerBlock',
    summary: 'Remove a block',
    description:
      'Removes a block for good (its task is untouched). `?expectedVersion=` (optional): 409 ' +
      `\`VERSION_CONFLICT\` if the block changed meanwhile. ${PROTECTED_NOTE}`,
    responses: { 204: { description: 'Removed.' }, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('blocks/:blockId')
  async remove(
    @CurrentUser() user: RequestPrincipal,
    @blockId() id: string,
    @Query(new ZodValidationPipe(plannerExpectedVersionParamsSchema))
    query: PlannerExpectedVersionQuery,
  ): Promise<void> {
    await mapped(() => this.planner.deleteBlock(user.userId, id, query.expectedVersion));
  }

  @ApiDoc({
    operationId: 'getPlannerSuggestions',
    summary: 'Suggest a schedule for a day',
    description:
      'Read-only: proposes blocks for your open top-level tasks in the free available time of ' +
      '`date` (a deterministic heuristic over due dates, urgent/important, priority, estimates ' +
      'and your estimate-vs-actual history). Changes nothing; confirm with ' +
      `\`POST /planner/suggestions/apply\`. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The proposal.', schema: plannerSuggestionsSchema },
      400: { description: 'Malformed date.', schema: validationFailedErrorSchema },
    },
  })
  @Get('suggestions')
  suggestions(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(plannerSuggestionsParamsSchema)) query: PlannerSuggestionsQuery,
  ): Promise<PlannerSuggestions> {
    return mapped(() => this.planner.suggestions(user.userId, query));
  }

  @ApiDoc({
    operationId: 'applyPlannerSuggestions',
    summary: 'Apply the suggested blocks you confirmed',
    description:
      'Creates the confirmed (possibly edited or partial) suggested blocks in one transaction ' +
      'after re-checking them against your current plan: all or none. ' +
      `${PROTECTED_NOTE}`,
    responses: {
      201: { description: 'The blocks created.', schema: plannerSuggestionsAppliedSchema },
      400: invalid,
      404: notFound,
      409: { description: 'They no longer fit.', schema: plannerSuggestionConflictErrorSchema },
    },
  })
  @HttpCode(HttpStatus.CREATED)
  @Post('suggestions/apply')
  applySuggestions(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(plannerSuggestionsApplyBodySchema))
    body: PlannerSuggestionsApplyRequest,
  ): Promise<PlannerSuggestionsApplied> {
    return mapped(() => this.planner.applySuggestions(user.userId, body));
  }

  @ApiDoc({
    operationId: 'getPlannerAvailability',
    summary: 'Your available hours',
    description: `Your available hours per weekday (09:00–17:00 daily until you save some). ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'Your hours.', schema: plannerAvailabilitySchema } },
  })
  @Get('availability')
  availability(@CurrentUser() user: RequestPrincipal): Promise<PlannerAvailability> {
    return mapped(() => this.planner.availability(user.userId));
  }

  @ApiDoc({
    operationId: 'putPlannerAvailability',
    summary: 'Set your available hours',
    description: `Replaces your available hours for all seven weekdays. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'Your hours.', schema: plannerAvailabilitySchema },
      400: invalid,
    },
  })
  @Put('availability')
  saveAvailability(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(plannerAvailabilityBodySchema))
    body: PlannerAvailabilityUpdateRequest,
  ): Promise<PlannerAvailability> {
    return mapped(() => this.planner.saveAvailability(user.userId, body));
  }
}
