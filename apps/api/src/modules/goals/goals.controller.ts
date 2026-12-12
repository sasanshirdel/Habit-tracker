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
  Query,
} from '@nestjs/common';
import { GOAL_DELETED_RESTORE_DAYS, type Goal, type GoalList } from '@habit/shared-types';
import type {
  GoalCreateRequest,
  GoalExpectedVersionQuery,
  GoalListQuery,
  GoalUpdateRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { entitlementForbiddenErrorSchema } from '../billing/index.js';
import { GoalService } from './goal.service.js';
import { toGoalsApiError } from './goals-api.errors.js';
import {
  goalConflictErrorSchema,
  goalCreateBodySchema,
  goalExpectedVersionParamsSchema,
  goalIdParamSchema,
  goalListQueryParamsSchema,
  goalListSchema,
  goalNotFoundErrorSchema,
  goalSchema,
  goalUpdateBodySchema,
} from './goals.schemas.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Another user’s goal answers 404 exactly like a missing one.';
const EXPECTED_VERSION_NOTE =
  '`?expectedVersion=` (optional): the goal `version` you last saw; refused with 409 ' +
  '`VERSION_CONFLICT` if it changed meanwhile, unless the request changes nothing.';

const notFound = { description: 'No such goal of yours.', schema: goalNotFoundErrorSchema };
const conflict = { description: 'Conflict.', schema: goalConflictErrorSchema };
const one = (description: string) => ({ description, schema: goalSchema });

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toGoalsApiError(error);
  }
}

/**
 * Goals API (backlog P4-01, ADR-0039) under `/api/v1/goals`. No `@Public`, so the global
 * `AuthGuard` requires a session and, for writes, the CSRF token; every query is owner-scoped.
 */
@ApiTag('Goals', 'Create, prioritise, track the status of, archive and delete your goals.')
@RequiresModule('goals')
@Controller('goals')
export class GoalsController {
  constructor(private readonly goals: GoalService) {}

  @ApiDoc({
    operationId: 'listGoals',
    summary: 'List your goals',
    description:
      '`state`: `active` (default), `archived`, or `deleted` (deleted less than ' +
      `${GOAL_DELETED_RESTORE_DAYS} days ago, still restorable). Filters: \`status\`, \`type\`, ` +
      '`categoryId` (an id, or `none` for uncategorised). `sort`: `priority` (default; highest ' +
      'first, then soonest target date), `target_date` (soonest first, none last) or `created` ' +
      `(newest first). ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'Your goals.', schema: goalListSchema },
      400: { description: 'Malformed query.', schema: validationFailedErrorSchema },
    },
  })
  @Get()
  list(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(goalListQueryParamsSchema)) query: GoalListQuery,
  ): Promise<GoalList> {
    return mapped(() => this.goals.list(user.userId, query));
  }

  @ApiDoc({
    operationId: 'createGoal',
    summary: 'Create a goal',
    description: `Creates a private goal. ${PROTECTED_NOTE}`,
    responses: {
      201: one('The new goal.'),
      400: { description: 'Malformed body or broken rules.', schema: validationFailedErrorSchema },
      403: {
        description: 'Your plan allows no more active goals (`ENTITLEMENT_LIMIT`), or CSRF.',
        schema: entitlementForbiddenErrorSchema,
      },
      404: { description: '`categoryId` is not one of yours.', schema: goalNotFoundErrorSchema },
    },
  })
  @HttpCode(HttpStatus.CREATED)
  @Post()
  create(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(goalCreateBodySchema)) body: GoalCreateRequest,
  ): Promise<Goal> {
    return mapped(() => this.goals.create(user.userId, body));
  }

  @ApiDoc({
    operationId: 'getGoal',
    summary: 'Get a goal',
    description: `One of your goals (archived ones too). ${PROTECTED_NOTE}`,
    responses: { 200: one('The goal.'), 404: notFound },
  })
  @Get(':goalId')
  get(
    @CurrentUser() user: RequestPrincipal,
    @Param('goalId', new ZodValidationPipe(goalIdParamSchema)) goalId: string,
  ): Promise<Goal> {
    return mapped(() => this.goals.get(user.userId, goalId));
  }

  @ApiDoc({
    operationId: 'updateGoal',
    summary: 'Edit a goal or change its status',
    description: `Archived goals are read-only (409 \`GOAL_ARCHIVED\`). ${PROTECTED_NOTE}`,
    responses: {
      200: one('The goal after the edit.'),
      400: { description: 'Malformed body or broken rules.', schema: validationFailedErrorSchema },
      403: {
        description: 'Reopening would pass your plan limit (`ENTITLEMENT_LIMIT`), or CSRF.',
        schema: entitlementForbiddenErrorSchema,
      },
      404: notFound,
      409: conflict,
    },
  })
  @Patch(':goalId')
  update(
    @CurrentUser() user: RequestPrincipal,
    @Param('goalId', new ZodValidationPipe(goalIdParamSchema)) goalId: string,
    @Body(new ZodValidationPipe(goalUpdateBodySchema)) body: GoalUpdateRequest,
  ): Promise<Goal> {
    return mapped(() => this.goals.update(user.userId, goalId, body));
  }

  @ApiDoc({
    operationId: 'deleteGoal',
    summary: 'Delete a goal',
    description:
      'Soft-deletes the goal: it disappears everywhere (404) except the `deleted` list and your ' +
      `data export, can be brought back for ${GOAL_DELETED_RESTORE_DAYS} days with ` +
      '`POST /goals/{goalId}/undelete`, and is then erased by a daily job. Deleting it again ' +
      `inside that window changes nothing. ${EXPECTED_VERSION_NOTE} ${PROTECTED_NOTE}`,
    responses: { 204: { description: 'Deleted.' }, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':goalId')
  async delete(
    @CurrentUser() user: RequestPrincipal,
    @Param('goalId', new ZodValidationPipe(goalIdParamSchema)) goalId: string,
    @Query(new ZodValidationPipe(goalExpectedVersionParamsSchema)) query: GoalExpectedVersionQuery,
  ): Promise<void> {
    await mapped(() => this.goals.delete(user.userId, goalId, query.expectedVersion));
  }

  @ApiDoc({
    operationId: 'archiveGoal',
    summary: 'Archive a goal',
    description:
      'Moves the goal out of the active list and makes it read-only; archiving an archived goal ' +
      `changes nothing. ${EXPECTED_VERSION_NOTE} ${PROTECTED_NOTE}`,
    responses: { 200: one('The archived goal.'), 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':goalId/archive')
  archive(
    @CurrentUser() user: RequestPrincipal,
    @Param('goalId', new ZodValidationPipe(goalIdParamSchema)) goalId: string,
    @Query(new ZodValidationPipe(goalExpectedVersionParamsSchema)) query: GoalExpectedVersionQuery,
  ): Promise<Goal> {
    return mapped(() => this.goals.archive(user.userId, goalId, query.expectedVersion));
  }

  @ApiDoc({
    operationId: 'restoreGoal',
    summary: 'Restore an archived goal',
    description: `Brings an archived goal back to the active list; a no-op for an active one. ${EXPECTED_VERSION_NOTE} ${PROTECTED_NOTE}`,
    responses: {
      200: one('The restored goal.'),
      403: {
        description: 'Your plan allows no more active goals (`ENTITLEMENT_LIMIT`), or CSRF.',
        schema: entitlementForbiddenErrorSchema,
      },
      404: notFound,
      409: conflict,
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':goalId/restore')
  restore(
    @CurrentUser() user: RequestPrincipal,
    @Param('goalId', new ZodValidationPipe(goalIdParamSchema)) goalId: string,
    @Query(new ZodValidationPipe(goalExpectedVersionParamsSchema)) query: GoalExpectedVersionQuery,
  ): Promise<Goal> {
    return mapped(() => this.goals.restore(user.userId, goalId, query.expectedVersion));
  }

  @ApiDoc({
    operationId: 'undeleteGoal',
    summary: 'Undelete a goal',
    description:
      `Brings a goal deleted less than ${GOAL_DELETED_RESTORE_DAYS} days ago back as it was ` +
      `(archived or active); a no-op for a goal that is not deleted. ${EXPECTED_VERSION_NOTE} ${PROTECTED_NOTE}`,
    responses: { 200: one('The goal.'), 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':goalId/undelete')
  undelete(
    @CurrentUser() user: RequestPrincipal,
    @Param('goalId', new ZodValidationPipe(goalIdParamSchema)) goalId: string,
    @Query(new ZodValidationPipe(goalExpectedVersionParamsSchema)) query: GoalExpectedVersionQuery,
  ): Promise<Goal> {
    return mapped(() => this.goals.undelete(user.userId, goalId, query.expectedVersion));
  }
}
