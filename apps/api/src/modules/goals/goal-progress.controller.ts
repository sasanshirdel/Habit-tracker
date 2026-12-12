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
  GOAL_MILESTONE_MAX,
  GOAL_PROGRESS_ENTRY_MAX,
  type GoalProgress,
} from '@habit/shared-types';
import type {
  GoalExpectedVersionQuery,
  GoalMilestoneCreateRequest,
  GoalMilestoneOrderRequest,
  GoalMilestoneUpdateRequest,
  GoalProgressEntryCreateRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { GoalProgressService } from './goal-progress.service.js';
import { toGoalsApiError } from './goals-api.errors.js';
import {
  goalChildNotFoundErrorSchema,
  goalExpectedVersionParamsSchema,
  goalIdParamSchema,
  goalMilestoneCreateBodySchema,
  goalMilestoneIdParamSchema,
  goalMilestoneOrderBodySchema,
  goalMilestoneUpdateBodySchema,
  goalNotFoundErrorSchema,
  goalProgressConflictErrorSchema,
  goalProgressEntryCreateBodySchema,
  goalProgressRefusedErrorSchema,
  goalProgressSchema,
} from './goals.schemas.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Another user’s goal, and a deleted one, answer 404 exactly like a missing one. ' +
  'Writes lock the goal, are refused on an archived goal (409 `GOAL_ARCHIVED`) and bump its ' +
  '`version`.';

const invalid = { description: 'Malformed request.', schema: validationFailedErrorSchema };
const notFound = { description: 'No such goal of yours.', schema: goalNotFoundErrorSchema };
const childNotFound = {
  description: 'No such goal of yours, or no such milestone / entry of it.',
  schema: goalChildNotFoundErrorSchema,
};
const conflict = { description: 'Conflict.', schema: goalProgressConflictErrorSchema };
const view = (description: string) => ({ description, schema: goalProgressSchema });

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toGoalsApiError(error);
  }
}

const goalId = () => Param('goalId', new ZodValidationPipe(goalIdParamSchema));
const milestoneId = () => Param('milestoneId', new ZodValidationPipe(goalMilestoneIdParamSchema));

/**
 * Goal milestones and progress history (backlog P4-02, ADR-0041) under
 * `/api/v1/goals/{goalId}/…`. Every answer is the goal's whole progress view, so a client needs
 * one cache entry per goal.
 */
@ApiTag('Goal progress', 'Milestones, measurable progress and its history for your goals.')
@RequiresModule('goals')
@Controller('goals/:goalId')
export class GoalProgressController {
  constructor(private readonly progress: GoalProgressService) {}

  @ApiDoc({
    operationId: 'getGoalProgress',
    summary: 'Get a goal’s milestones and progress',
    description:
      'The milestones in order, the whole progress history (newest first, at most ' +
      `${GOAL_PROGRESS_ENTRY_MAX} entries), the computed summary and the cumulative series. ` +
      'Archived goals too. A goal with a target amount is measured by its entries; one without ' +
      `by the share of milestones done. ${PROTECTED_NOTE}`,
    responses: { 200: view('The progress view.'), 404: notFound },
  })
  @Get('progress')
  get(@CurrentUser() user: RequestPrincipal, @goalId() id: string): Promise<GoalProgress> {
    return mapped(() => this.progress.get(user.userId, id));
  }

  @ApiDoc({
    operationId: 'addGoalProgressEntry',
    summary: 'Record, correct or void progress',
    description:
      'Appends an entry to the goal’s append-only history: a `record`, or a `correction` / ' +
      '`void` that replaces an earlier entry that still stands. Needs a goal with a target ' +
      `amount (409 \`GOAL_NOT_MEASURABLE\`); at most ${GOAL_PROGRESS_ENTRY_MAX} entries per goal. ` +
      PROTECTED_NOTE,
    responses: {
      201: view('The progress view with the new entry.'),
      400: invalid,
      404: childNotFound,
      409: conflict,
      422: { description: 'Date after your today.', schema: goalProgressRefusedErrorSchema },
    },
  })
  @HttpCode(HttpStatus.CREATED)
  @Post('progress-entries')
  addEntry(
    @CurrentUser() user: RequestPrincipal,
    @goalId() id: string,
    @Body(new ZodValidationPipe(goalProgressEntryCreateBodySchema))
    body: GoalProgressEntryCreateRequest,
  ): Promise<GoalProgress> {
    return mapped(() => this.progress.addEntry(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'addGoalMilestone',
    summary: 'Add a milestone',
    description: `Appends a milestone (at most ${GOAL_MILESTONE_MAX} per goal). ${PROTECTED_NOTE}`,
    responses: {
      201: view('The progress view with the new milestone.'),
      400: invalid,
      404: notFound,
      409: conflict,
    },
  })
  @HttpCode(HttpStatus.CREATED)
  @Post('milestones')
  addMilestone(
    @CurrentUser() user: RequestPrincipal,
    @goalId() id: string,
    @Body(new ZodValidationPipe(goalMilestoneCreateBodySchema)) body: GoalMilestoneCreateRequest,
  ): Promise<GoalProgress> {
    return mapped(() => this.progress.addMilestone(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'reorderGoalMilestones',
    summary: 'Reorder the milestones',
    description: `Puts the milestones in the given order. ${PROTECTED_NOTE}`,
    responses: { 200: view('The progress view.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @Put('milestones/order')
  reorder(
    @CurrentUser() user: RequestPrincipal,
    @goalId() id: string,
    @Body(new ZodValidationPipe(goalMilestoneOrderBodySchema)) body: GoalMilestoneOrderRequest,
  ): Promise<GoalProgress> {
    return mapped(() => this.progress.reorderMilestones(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'updateGoalMilestone',
    summary: 'Edit or tick off a milestone',
    description: `Changes a milestone’s fields and/or its done flag. ${PROTECTED_NOTE}`,
    responses: {
      200: view('The progress view.'),
      400: invalid,
      404: childNotFound,
      409: conflict,
    },
  })
  @Patch('milestones/:milestoneId')
  updateMilestone(
    @CurrentUser() user: RequestPrincipal,
    @goalId() id: string,
    @milestoneId() mid: string,
    @Body(new ZodValidationPipe(goalMilestoneUpdateBodySchema)) body: GoalMilestoneUpdateRequest,
  ): Promise<GoalProgress> {
    return mapped(() => this.progress.updateMilestone(user.userId, id, mid, body));
  }

  @ApiDoc({
    operationId: 'deleteGoalMilestone',
    summary: 'Remove a milestone',
    description:
      'Removes the milestone for good (milestones are plans; the progress history is kept). ' +
      '`?expectedVersion=` (optional): the goal `version` you last saw. ' +
      PROTECTED_NOTE,
    responses: { 200: view('The progress view.'), 404: childNotFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Delete('milestones/:milestoneId')
  deleteMilestone(
    @CurrentUser() user: RequestPrincipal,
    @goalId() id: string,
    @milestoneId() mid: string,
    @Query(new ZodValidationPipe(goalExpectedVersionParamsSchema)) query: GoalExpectedVersionQuery,
  ): Promise<GoalProgress> {
    return mapped(() => this.progress.deleteMilestone(user.userId, id, mid, query.expectedVersion));
  }
}
