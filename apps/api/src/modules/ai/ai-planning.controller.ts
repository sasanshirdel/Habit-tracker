import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { AI_PLANNING_LIMITS, type AiPlanDraft } from '@habit/shared-types';
import type {
  AiGoalBreakdownRequest,
  AiPlanApplyRequest,
  AiWeekPlanRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { RequiresEntitlement } from '../billing/index.js';
import { toAiCoachApiError } from './ai-coach-api.errors.js';
import {
  aiCoachForbiddenErrorSchema,
  aiCoachTooManyErrorSchema,
  aiCoachUnavailableErrorSchema,
  aiContentBlockedErrorSchema,
} from './ai-coach.schemas.js';
import {
  aiGoalBreakdownBodySchema,
  aiGoalIdParamSchema,
  aiInvalidOutputErrorSchema,
  aiPlanApplyBodySchema,
  aiPlanConflictErrorSchema,
  aiPlanDraftIdParamSchema,
  aiPlanDraftSchema,
  aiPlanNotFoundErrorSchema,
  aiWeekPlanBodySchema,
} from './ai-planning.schemas.js';
import { AiPlanningService } from './ai-planning.service.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Private: another user’s goal or draft answers 404 exactly like a missing one; ' +
  'goal text and AI answers are never logged.';
const GATED_NOTE = `403 \`AI_DISABLED\` until you turn the AI coach on (\`details.reason\` \`ai_disabled\`) or while the “tasks & goals” source is off (\`source_disabled\`). ${PROTECTED_NOTE}`;

const notFound = { description: 'Not one of yours.', schema: aiPlanNotFoundErrorSchema };
const forbidden = {
  description: 'AI off, source off, or CSRF.',
  schema: aiCoachForbiddenErrorSchema,
};
const invalid = { description: 'Malformed input.', schema: validationFailedErrorSchema };
const conflict = { description: 'Not applicable any more.', schema: aiPlanConflictErrorSchema };
const tooMany = { description: 'AI rate or quota limit.', schema: aiCoachTooManyErrorSchema };
const unavailable = {
  description: 'AI unavailable or paused.',
  schema: aiCoachUnavailableErrorSchema,
};

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toAiCoachApiError(error);
  }
}

const draftId = () => Param('draftId', new ZodValidationPipe(aiPlanDraftIdParamSchema));

/**
 * AI goal breakdown and weekly planning (backlog P7-06, ADR-0066) under `/api/v1/ai`. Both
 * proposals are drafts: nothing changes until you apply one, and an apply runs exactly once.
 */
@ApiTag('AI coach', 'Opt-in AI coach conversations over the data you choose to share.')
@RequiresModule('ai_coach')
@Controller('ai')
export class AiPlanningController {
  constructor(private readonly planning: AiPlanningService) {}

  @ApiDoc({
    operationId: 'breakDownGoalWithAi',
    summary: 'Propose a breakdown of a goal',
    description: `Asks the AI (through the gateway: kill switch, rate limit, quota — ADR-0062) for ${AI_PLANNING_LIMITS.milestonesMin}–${AI_PLANNING_LIMITS.milestonesMax} milestones with up to ${AI_PLANNING_LIMITS.tasksPerMilestoneMax} tasks each. The answer is validated against a schema; titles are cut and dates clamped into the goal’s range. Stored as a draft that expires in ${AI_PLANNING_LIMITS.expiryMinutes} minutes; nothing is created until you apply it. ${GATED_NOTE}`,
    responses: {
      201: { description: 'The draft to review.', schema: aiPlanDraftSchema },
      400: invalid,
      403: forbidden,
      404: notFound,
      409: conflict,
      422: { description: 'Refused by the content policy.', schema: aiContentBlockedErrorSchema },
      429: tooMany,
      502: { description: 'Unusable AI answer.', schema: aiInvalidOutputErrorSchema },
      503: unavailable,
    },
  })
  @RequiresEntitlement('ai.coach')
  @Post('goals/:goalId/breakdown')
  breakdown(
    @CurrentUser() user: RequestPrincipal,
    @Param('goalId', new ZodValidationPipe(aiGoalIdParamSchema)) goalId: string,
    @Body(new ZodValidationPipe(aiGoalBreakdownBodySchema)) body: AiGoalBreakdownRequest,
  ): Promise<AiPlanDraft> {
    return mapped(() => this.planning.breakdown(user.userId, goalId, body));
  }

  @ApiDoc({
    operationId: 'planWeekWithAi',
    summary: 'Propose a plan for a week',
    description: `Places your open tasks into the free time of the week with the deterministic schedule engine (P4-10: availability, existing blocks, due dates, Eisenhower, priority; at most ${AI_PLANNING_LIMITS.weekBlocksPerDayMax} blocks a day), then lets the AI rank and explain the blocks — it cannot move or add one. Every block passes the conflict check. When AI is unavailable (provider off, quota, rate limit, budget or an unusable answer) the plan is the engine’s alone, with \`fallbackReason\`. Stored as a draft that expires in ${AI_PLANNING_LIMITS.expiryMinutes} minutes. ${GATED_NOTE}`,
    responses: {
      201: { description: 'The draft to review.', schema: aiPlanDraftSchema },
      400: invalid,
      403: forbidden,
      409: conflict,
    },
  })
  @RequiresEntitlement('ai.coach')
  @Post('planning/week')
  week(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(aiWeekPlanBodySchema)) body: AiWeekPlanRequest,
  ): Promise<AiPlanDraft> {
    return mapped(() => this.planning.weekPlan(user.userId, body));
  }

  @ApiDoc({
    operationId: 'getAiPlanDraft',
    summary: 'A planning draft',
    description: `Unapplied drafts past their expiry are marked \`expired\` first. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The draft.', schema: aiPlanDraftSchema },
      400: invalid,
      404: notFound,
    },
  })
  @Get('plan-drafts/:draftId')
  get(@CurrentUser() user: RequestPrincipal, @draftId() id: string): Promise<AiPlanDraft> {
    return mapped(() => this.planning.get(user.userId, id));
  }

  @ApiDoc({
    operationId: 'applyAiPlanDraft',
    summary: 'Apply the items you kept',
    description: `Creates the kept items once, as you, through the normal services: milestones on the goal and tasks linked to it, or planner blocks (each date re-checked against your current plan; a block that no longer fits is skipped and counted). The goal must still be yours. Applying again returns the draft unchanged and never creates anything twice. ${GATED_NOTE}`,
    responses: {
      200: { description: 'The draft after the apply.', schema: aiPlanDraftSchema },
      400: invalid,
      403: forbidden,
      404: notFound,
      409: conflict,
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post('plan-drafts/:draftId/apply')
  apply(
    @CurrentUser() user: RequestPrincipal,
    @draftId() id: string,
    @Body(new ZodValidationPipe(aiPlanApplyBodySchema)) body: AiPlanApplyRequest,
  ): Promise<AiPlanDraft> {
    return mapped(() => this.planning.apply(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'discardAiPlanDraft',
    summary: 'Discard a planning draft',
    description: `Nothing is created; the draft can no longer be applied. Discarding again returns it unchanged. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The discarded draft.', schema: aiPlanDraftSchema },
      400: invalid,
      404: notFound,
      409: conflict,
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post('plan-drafts/:draftId/discard')
  discard(@CurrentUser() user: RequestPrincipal, @draftId() id: string): Promise<AiPlanDraft> {
    return mapped(() => this.planning.discard(user.userId, id));
  }
}
