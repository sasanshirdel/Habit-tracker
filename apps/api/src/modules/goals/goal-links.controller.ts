import { Controller, Get, Param } from '@nestjs/common';
import { GOAL_LINKS_MAX, type GoalLinks } from '@habit/shared-types';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag } from '../../openapi/index.js';
import { GoalLinksService } from './goal-links.service.js';
import { toGoalsApiError } from './goals-api.errors.js';
import { goalIdParamSchema, goalLinksSchema, goalNotFoundErrorSchema } from './goals.schemas.js';
import { RequiresModule } from '../../common/system/index.js';

/**
 * Links of a goal (backlog P4-03, ADR-0042) under `/api/v1/goals/{goalId}/links`: the habits and
 * tasks that contribute to it. Signed in only; owner-scoped (another user's goal answers 404).
 */
@ApiTag('Goal links', 'The habits and tasks that contribute to your goals.')
@RequiresModule('goals')
@Controller('goals/:goalId')
export class GoalLinksController {
  constructor(private readonly links: GoalLinksService) {}

  @ApiDoc({
    operationId: 'getGoalLinks',
    summary: 'List the habits and tasks linked to a goal',
    description:
      'Your habits and top-level tasks whose `goalId` is this goal (archived goals too), active ' +
      'ones first; deleted habits and tasks are left out until undeleted. `taskCounts` counts ' +
      'linked tasks that are neither archived nor cancelled. At most ' +
      `${GOAL_LINKS_MAX} of each (\`truncated\`). Link or unlink with \`goalId\` on ` +
      '`PATCH /habits/{habitId}` and `PATCH /tasks/{taskId}`. Signed in only; rate-limit class ' +
      '`default` (per user). Another user’s goal answers 404 exactly like a missing one.',
    responses: {
      200: { description: 'What contributes to the goal.', schema: goalLinksSchema },
      404: { description: 'No such goal of yours.', schema: goalNotFoundErrorSchema },
    },
  })
  @Get('links')
  async get(
    @CurrentUser() user: RequestPrincipal,
    @Param('goalId', new ZodValidationPipe(goalIdParamSchema)) goalId: string,
  ): Promise<GoalLinks> {
    try {
      return await this.links.links(user.userId, goalId);
    } catch (error) {
      throw toGoalsApiError(error);
    }
  }
}
