import { HttpStatus } from '@nestjs/common';
import { AI_COACH_LIMITS } from '@habit/shared-types';
import { ApiException } from '../../common/errors/api-exception.js';
import {
  AiCoachDisabledError,
  AiCoachLimitError,
  AiConversationNotFoundError,
} from './ai-coach.service.js';
import {
  AiToolActionNotFoundError,
  AiToolActionStateError,
  AiToolsDisabledError,
} from './ai-tool-actions.service.js';
import {
  AiPlanNotFoundError,
  AiPlanSourceDisabledError,
  AiPlanStateError,
} from './ai-planning.service.js';

/**
 * Maps the AI coach's domain errors onto the API error envelope (ADR-0009, ADR-0063). Messages
 * never echo content. The gateway's own `AI_*` errors are already `ApiException`s and pass through.
 */
export function toAiCoachApiError(error: unknown): unknown {
  if (error instanceof AiConversationNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Conversation not found.');
  }
  if (error instanceof AiToolActionNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Tool action not found.');
  }
  if (error instanceof AiToolActionStateError) {
    const message = {
      expired: 'This proposal has expired. Ask the coach again.',
      rejected: 'This proposal was rejected.',
      already_decided: 'This proposal was already confirmed.',
    }[error.reason];
    return new ApiException(HttpStatus.CONFLICT, 'CONFLICT', message, { reason: error.reason });
  }
  if (error instanceof AiPlanNotFoundError) {
    return new ApiException(
      HttpStatus.NOT_FOUND,
      'NOT_FOUND',
      error.what === 'goal' ? 'Goal not found.' : 'Draft not found.',
    );
  }
  if (error instanceof AiPlanStateError) {
    const message = {
      expired: 'This proposal has expired. Ask again.',
      discarded: 'This proposal was discarded.',
      already_applied: 'This proposal was already applied.',
    }[error.reason];
    return new ApiException(HttpStatus.CONFLICT, 'CONFLICT', message, { reason: error.reason });
  }
  if (error instanceof AiPlanSourceDisabledError) {
    return new ApiException(
      HttpStatus.FORBIDDEN,
      'AI_DISABLED',
      'Sharing tasks and goals with AI is off. Turn it on in settings first.',
      { reason: 'source_disabled' },
    );
  }
  if (error instanceof AiCoachDisabledError || error instanceof AiToolsDisabledError) {
    return new ApiException(
      HttpStatus.FORBIDDEN,
      'AI_DISABLED',
      'The AI coach is off. Turn it on in settings first.',
      { reason: 'ai_disabled' },
    );
  }
  if (error instanceof AiCoachLimitError) {
    return error.limit === 'conversations'
      ? new ApiException(
          HttpStatus.CONFLICT,
          'CONFLICT',
          `You can keep at most ${AI_COACH_LIMITS.conversationsMax} conversations.`,
          { reason: 'conversation_limit', limit: AI_COACH_LIMITS.conversationsMax },
        )
      : new ApiException(
          HttpStatus.CONFLICT,
          'CONFLICT',
          `A conversation keeps at most ${AI_COACH_LIMITS.messagesPerConversationMax} messages.`,
          { reason: 'message_limit', limit: AI_COACH_LIMITS.messagesPerConversationMax },
        );
  }
  return error;
}
