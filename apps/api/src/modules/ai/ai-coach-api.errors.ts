import { HttpStatus } from '@nestjs/common';
import { AI_COACH_LIMITS } from '@habit/shared-types';
import { ApiException } from '../../common/errors/api-exception.js';
import {
  AiCoachDisabledError,
  AiCoachLimitError,
  AiConversationNotFoundError,
} from './ai-coach.service.js';

/**
 * Maps the AI coach's domain errors onto the API error envelope (ADR-0009, ADR-0063). Messages
 * never echo content. The gateway's own `AI_*` errors are already `ApiException`s and pass through.
 */
export function toAiCoachApiError(error: unknown): unknown {
  if (error instanceof AiConversationNotFoundError) {
    return new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Conversation not found.');
  }
  if (error instanceof AiCoachDisabledError) {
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
