import { Controller, Get, HttpCode, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { AI_TOOL_LIMITS, type AiToolAction, type AiToolActionList } from '@habit/shared-types';
import type { AiToolActionListQuery } from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { toAiCoachApiError } from './ai-coach-api.errors.js';
import {
  aiCoachForbiddenErrorSchema,
  aiToolActionConflictErrorSchema,
  aiToolActionIdParamSchema,
  aiToolActionListQueryParamsSchema,
  aiToolActionListSchema,
  aiToolActionNotFoundErrorSchema,
  aiToolActionSchema,
} from './ai-coach.schemas.js';
import { AiToolActionsService } from './ai-tool-actions.service.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Private: another user’s action answers 404 exactly like a missing one.';

const notFound = { description: 'Not one of yours.', schema: aiToolActionNotFoundErrorSchema };
const conflict = {
  description: 'Expired, rejected or already decided.',
  schema: aiToolActionConflictErrorSchema,
};

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toAiCoachApiError(error);
  }
}

const actionId = () => Param('actionId', new ZodValidationPipe(aiToolActionIdParamSchema));

/**
 * Controlled AI tools (backlog P7-04, ADR-0064) under `/api/v1/ai/tool-actions`: the coach's
 * proposals and lookups, and the user's confirm / reject. Nothing the coach proposes changes your
 * data until you confirm it here; a confirm runs the action exactly once.
 */
@ApiTag('AI coach', 'Opt-in AI coach conversations over the data you choose to share.')
@RequiresModule('ai_coach')
@Controller('ai/tool-actions')
export class AiToolActionsController {
  constructor(private readonly actions: AiToolActionsService) {}

  @ApiDoc({
    operationId: 'listAiToolActions',
    summary: 'The coach’s proposed and past actions',
    description: `Newest first (at most 100); filter with \`status\` (e.g. \`proposed\`) and \`conversationId\`. Proposals older than ${AI_TOOL_LIMITS.expiryMinutes} minutes are marked \`expired\` first. Works whether the coach is on or off. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'Your actions.', schema: aiToolActionListSchema },
      400: { description: 'Malformed input.', schema: validationFailedErrorSchema },
    },
  })
  @Get()
  list(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(aiToolActionListQueryParamsSchema)) query: AiToolActionListQuery,
  ): Promise<AiToolActionList> {
    return mapped(() => this.actions.list(user.userId, query));
  }

  @ApiDoc({
    operationId: 'confirmAiToolAction',
    summary: 'Confirm a proposed action',
    description: `Runs the proposal once, as you, through the same service and checks as the normal API; its input is re-validated and the data source must still be shared. The answer is the action as it ended (\`executed\` with \`result\`, or \`failed\` with \`errorCode\`). Confirming again returns it unchanged and never runs it twice. 403 \`AI_DISABLED\` while the coach is off. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The action after the confirm.', schema: aiToolActionSchema },
      400: { description: 'Malformed id.', schema: validationFailedErrorSchema },
      403: { description: 'Coach off, or CSRF.', schema: aiCoachForbiddenErrorSchema },
      404: notFound,
      409: conflict,
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':actionId/confirm')
  confirm(@CurrentUser() user: RequestPrincipal, @actionId() id: string): Promise<AiToolAction> {
    return mapped(() => this.actions.confirm(user.userId, id));
  }

  @ApiDoc({
    operationId: 'rejectAiToolAction',
    summary: 'Reject a proposed action',
    description: `Nothing is changed; the proposal can no longer be confirmed. Rejecting again returns it unchanged. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The rejected action.', schema: aiToolActionSchema },
      400: { description: 'Malformed id.', schema: validationFailedErrorSchema },
      404: notFound,
      409: conflict,
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':actionId/reject')
  reject(@CurrentUser() user: RequestPrincipal, @actionId() id: string): Promise<AiToolAction> {
    return mapped(() => this.actions.reject(user.userId, id));
  }
}
