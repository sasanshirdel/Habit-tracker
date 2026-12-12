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
} from '@nestjs/common';
import type {
  AiContextPreview,
  AiConversationDetail,
  AiConversationList,
  AiConversationSummary,
  AiMessageExchange,
  AiSettings,
} from '@habit/shared-types';
import type {
  AiConversationCreateRequest,
  AiConversationUpdateRequest,
  AiMessageSendRequest,
  AiSettingsSaveRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { RequiresEntitlement } from '../billing/index.js';
import { toAiCoachApiError } from './ai-coach-api.errors.js';
import {
  aiCoachConflictErrorSchema,
  aiCoachForbiddenErrorSchema,
  aiCoachTooManyErrorSchema,
  aiCoachUnavailableErrorSchema,
  aiContentBlockedErrorSchema,
  aiContextPreviewSchema,
  aiConversationBulkDeleteSchema,
  aiConversationCreateBodySchema,
  aiConversationDetailSchema,
  aiConversationIdParamSchema,
  aiConversationListSchema,
  aiConversationNotFoundErrorSchema,
  aiConversationSummarySchema,
  aiConversationUpdateBodySchema,
  aiMessageExchangeSchema,
  aiMessageSendBodySchema,
  aiSettingsBodySchema,
  aiSettingsSchema,
} from './ai-coach.schemas.js';
import { AiCoachService } from './ai-coach.service.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Private: another user’s conversation answers 404 exactly like a missing one, and ' +
  'message content is never logged.';
const GATED_NOTE = `403 \`AI_DISABLED\` until you turn the coach on. ${PROTECTED_NOTE}`;

const notFound = { description: 'Not one of yours.', schema: aiConversationNotFoundErrorSchema };
const forbidden = { description: 'Coach off, or CSRF.', schema: aiCoachForbiddenErrorSchema };
const invalid = { description: 'Malformed input.', schema: validationFailedErrorSchema };
const conflict = { description: 'Limit reached.', schema: aiCoachConflictErrorSchema };

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toAiCoachApiError(error);
  }
}

const conversationId = () =>
  Param('conversationId', new ZodValidationPipe(aiConversationIdParamSchema));

/**
 * AI coach API (backlog P7-03, ADR-0063) under `/api/v1/ai`: the opt-in and data-source toggles,
 * "what the coach sees", conversations and messages. No `@Public`: the global `AuthGuard` requires
 * a session and, for writes, the CSRF token. Messages go through `AiGateway` (ADR-0062).
 */
@ApiTag('AI coach', 'Opt-in AI coach conversations over the data you choose to share.')
@RequiresModule('ai_coach')
@Controller('ai')
export class AiCoachController {
  constructor(private readonly coach: AiCoachService) {}

  @ApiDoc({
    operationId: 'getAiSettings',
    summary: 'AI coach opt-in and data sources',
    description: `Whether the coach is on, when you consented, which of your data it may read, and how many conversations you keep. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'The settings.', schema: aiSettingsSchema } },
  })
  @Get('settings')
  settings(@CurrentUser() user: RequestPrincipal): Promise<AiSettings> {
    return mapped(() => this.coach.settings(user.userId));
  }

  @ApiDoc({
    operationId: 'saveAiSettings',
    summary: 'Turn the coach on or off, choose its data',
    description: `Turning on needs \`consent: true\` and records the consent time. Turning off blocks every coach call and keeps your conversations unless \`deleteHistory: true\`. Source toggles (journal and mood are off by default) can change any time. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'The settings.', schema: aiSettingsSchema }, 400: invalid },
  })
  @Put('settings')
  saveSettings(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(aiSettingsBodySchema)) body: AiSettingsSaveRequest,
  ): Promise<AiSettings> {
    return mapped(() => this.coach.saveSettings(user.userId, body));
  }

  @ApiDoc({
    operationId: 'getAiContextPreview',
    summary: 'What the coach sees',
    description: `The exact data your enabled sources would send with a message now: the last 14 local days, names, dates and counts (journal text only if you turned the journal on), within a token budget. Works whether the coach is on or off. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'The context.', schema: aiContextPreviewSchema } },
  })
  @Get('context-preview')
  preview(@CurrentUser() user: RequestPrincipal): Promise<AiContextPreview> {
    return mapped(() => this.coach.preview(user.userId));
  }

  @ApiDoc({
    operationId: 'listAiConversations',
    summary: 'Your coach conversations',
    description: `Most recent first. Works whether the coach is on or off, so you can read and delete your history. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'The conversations.', schema: aiConversationListSchema } },
  })
  @Get('conversations')
  list(@CurrentUser() user: RequestPrincipal): Promise<AiConversationList> {
    return mapped(() => this.coach.list(user.userId));
  }

  @ApiDoc({
    operationId: 'createAiConversation',
    summary: 'Start a conversation',
    description: `Starts an empty conversation. ${GATED_NOTE}`,
    responses: {
      201: { description: 'The conversation.', schema: aiConversationSummarySchema },
      400: invalid,
      403: forbidden,
      409: conflict,
    },
  })
  @Post('conversations')
  create(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(aiConversationCreateBodySchema)) body: AiConversationCreateRequest,
  ): Promise<AiConversationSummary> {
    return mapped(() => this.coach.create(user.userId, body));
  }

  @ApiDoc({
    operationId: 'deleteAllAiConversations',
    summary: 'Delete your coach history',
    description: `Deletes every conversation and message for good; works whether the coach is on or off. Usage records (ADR-0062) stay. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'How many were deleted.', schema: aiConversationBulkDeleteSchema },
    },
  })
  @Delete('conversations')
  removeAll(@CurrentUser() user: RequestPrincipal): Promise<{ deleted: number }> {
    return mapped(() => this.coach.removeAll(user.userId));
  }

  @ApiDoc({
    operationId: 'getAiConversation',
    summary: 'A conversation with its messages',
    description: `Oldest message first. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The conversation.', schema: aiConversationDetailSchema },
      404: notFound,
    },
  })
  @Get('conversations/:conversationId')
  get(
    @CurrentUser() user: RequestPrincipal,
    @conversationId() id: string,
  ): Promise<AiConversationDetail> {
    return mapped(() => this.coach.get(user.userId, id));
  }

  @ApiDoc({
    operationId: 'updateAiConversation',
    summary: 'Rename or archive a conversation',
    description: `Works whether the coach is on or off. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The conversation.', schema: aiConversationSummarySchema },
      400: invalid,
      404: notFound,
    },
  })
  @Patch('conversations/:conversationId')
  update(
    @CurrentUser() user: RequestPrincipal,
    @conversationId() id: string,
    @Body(new ZodValidationPipe(aiConversationUpdateBodySchema)) body: AiConversationUpdateRequest,
  ): Promise<AiConversationSummary> {
    return mapped(() => this.coach.update(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'deleteAiConversation',
    summary: 'Delete a conversation',
    description: `Deletes the conversation and its messages for good. ${PROTECTED_NOTE}`,
    responses: { 204: { description: 'Deleted.' }, 404: notFound },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('conversations/:conversationId')
  async remove(@CurrentUser() user: RequestPrincipal, @conversationId() id: string): Promise<void> {
    await mapped(() => this.coach.remove(user.userId, id));
  }

  @ApiDoc({
    operationId: 'sendAiMessage',
    summary: 'Ask the coach',
    description: `Sends your message with the context of your enabled sources through the AI gateway (kill switch, rate limit, quota, usage ledger — ADR-0062) and stores your message and the answer together; nothing is stored when the call fails. Not streamed. ${GATED_NOTE}`,
    responses: {
      201: { description: 'Your message and the answer.', schema: aiMessageExchangeSchema },
      400: invalid,
      403: forbidden,
      404: notFound,
      409: conflict,
      422: { description: 'Refused by the content policy.', schema: aiContentBlockedErrorSchema },
      429: { description: 'AI rate or quota limit.', schema: aiCoachTooManyErrorSchema },
      503: { description: 'AI unavailable or paused.', schema: aiCoachUnavailableErrorSchema },
    },
  })
  @RequiresEntitlement('ai.coach')
  @Post('conversations/:conversationId/messages')
  send(
    @CurrentUser() user: RequestPrincipal,
    @conversationId() id: string,
    @Body(new ZodValidationPipe(aiMessageSendBodySchema)) body: AiMessageSendRequest,
  ): Promise<AiMessageExchange> {
    return mapped(() => this.coach.send(user.userId, id, body));
  }
}
