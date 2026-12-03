import { z } from 'zod';
import { AI_COACH_LIMITS, AI_CONTEXT_SOURCES } from '@habit/shared-types';
import {
  aiConversationCreateSchema,
  aiConversationUpdateSchema,
  aiMessageSendSchema,
  aiSettingsSaveSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';

/**
 * Schemas of the AI coach routes (backlog P7-03, ADR-0063). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `ai-coach.test.ts`).
 */

const instant = (description: string) => z.iso.datetime().meta({ description });
const localDate = (description: string) => z.iso.date().meta({ description });

export const aiConversationIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your conversations.' });

export const aiSettingsBodySchema = aiSettingsSaveSchema.meta({
  description:
    'Turn the coach on (`enabled: true` with `consent: true`; the consent time is recorded) or off (`enabled: false`, optionally `deleteHistory: true` to delete every conversation), and/or change the context-source toggles (`sources`, omitted keys unchanged).',
});
export const aiConversationCreateBodySchema = aiConversationCreateSchema.meta({
  description: `An optional title (≤ ${AI_COACH_LIMITS.titleMaxLength} characters) and locale (default: your profile language).`,
});
export const aiConversationUpdateBodySchema = aiConversationUpdateSchema.meta({
  description: 'Rename (`title`, `null` clears it) or archive / unarchive (`archived`).',
});
export const aiMessageSendBodySchema = aiMessageSendSchema.meta({
  description: `Your message (1..${AI_COACH_LIMITS.messageMaxLength} characters) and an optional idempotency \`requestId\` (UUID): the same id twice answers 409 \`IDEMPOTENCY_KEY_REUSED\`, never a second charge.`,
});

const sourcesSchema = component(
  z.strictObject(
    Object.fromEntries(AI_CONTEXT_SOURCES.map((s) => [s, z.boolean()])) as Record<
      (typeof AI_CONTEXT_SOURCES)[number],
      z.ZodBoolean
    >,
  ),
  {
    id: 'AiContextSources',
    description:
      'Which of your data the coach may read. `journal` and `mood` are off until you turn them on.',
  },
);

export const aiSettingsSchema = component(
  z.strictObject({
    enabled: z.boolean().meta({ description: 'False until you opt in.' }),
    consentedAt: instant('When you last opted in (UTC); null if never.').nullable(),
    sources: sourcesSchema,
    conversationCount: z.int().min(0),
    available: z.boolean().meta({ description: 'Whether this deployment can run AI at all.' }),
  }),
  { id: 'AiSettings', description: 'Your AI coach opt-in and data-source choices.' },
);

const summaryShape = {
  id: z.uuid(),
  title: z.string().nullable(),
  locale: z.enum(['en', 'fa']),
  messageCount: z.int().min(0).max(AI_COACH_LIMITS.messagesPerConversationMax),
  archived: z.boolean(),
  createdAt: instant('Created (UTC).'),
  updatedAt: instant('Last message or change (UTC).'),
};

export const aiConversationSummarySchema = component(z.strictObject(summaryShape), {
  id: 'AiConversationSummary',
  description: 'One of your coach conversations. Private: only you can read it.',
});

export const aiConversationListSchema = component(
  z.strictObject({ items: z.array(aiConversationSummarySchema) }),
  {
    id: 'AiConversationList',
    description: `Your conversations, most recent first (at most ${AI_COACH_LIMITS.conversationsMax}).`,
  },
);

export const aiConversationMessageSchema = component(
  z.strictObject({
    id: z.uuid(),
    role: z.enum(['user', 'assistant']),
    content: z.string(),
    promptKey: z.string().nullable(),
    promptVersion: z.int().min(1).nullable(),
    createdAt: instant('Created (UTC).'),
  }),
  { id: 'AiConversationMessage', description: 'One message of a conversation.' },
);

export const aiConversationDetailSchema = component(
  z.strictObject({ ...summaryShape, messages: z.array(aiConversationMessageSchema) }),
  { id: 'AiConversationDetail', description: 'A conversation with its messages, oldest first.' },
);

export const aiMessageExchangeSchema = component(
  z.strictObject({
    conversation: aiConversationSummarySchema,
    userMessage: aiConversationMessageSchema,
    assistantMessage: aiConversationMessageSchema,
  }),
  { id: 'AiMessageExchange', description: 'Your stored message and the coach’s answer.' },
);

export const aiConversationBulkDeleteSchema = component(
  z.strictObject({ deleted: z.int().min(0) }),
  { id: 'AiConversationBulkDelete', description: 'How many conversations were deleted.' },
);

const contextSectionSchema = component(
  z.strictObject({
    source: z.enum(AI_CONTEXT_SOURCES),
    lines: z.array(z.string()),
    omitted: z.int().min(0),
  }),
  { id: 'AiContextSection', description: 'One data source’s lines exactly as sent.' },
);

export const aiContextPreviewSchema = component(
  z.strictObject({
    enabled: z.boolean(),
    sources: sourcesSchema,
    window: z.strictObject({ from: localDate('First day.'), to: localDate('Today (local).') }),
    sections: z.array(contextSectionSchema),
    text: z.string().meta({ description: 'The exact delimited data block sent to the provider.' }),
    estimatedTokens: z.int().min(0),
    budgetTokens: z.int().min(1),
    truncated: z.boolean(),
  }),
  {
    id: 'AiContextPreview',
    description:
      'What the coach sees: the data your enabled sources would send with a message right now.',
  },
);

export const aiConversationNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'AiConversationNotFoundError',
    description:
      '404 `NOT_FOUND`: not one of your conversations — missing and someone else’s look the same.',
  },
);

export const aiCoachForbiddenErrorSchema = component(
  errorEnvelopeWith(z.enum(['AI_DISABLED', 'CSRF_FAILED']), z.unknown().optional()),
  {
    id: 'AiCoachForbiddenError',
    description:
      '403 `AI_DISABLED` (`details.reason` `ai_disabled`): you have not turned the coach on; or `CSRF_FAILED`.',
  },
);

export const aiCoachConflictErrorSchema = component(
  errorEnvelopeWith(z.enum(['CONFLICT', 'IDEMPOTENCY_KEY_REUSED']), z.unknown().optional()),
  {
    id: 'AiCoachConflictError',
    description: `409 \`CONFLICT\` (\`details.reason\` \`conversation_limit\` — ${AI_COACH_LIMITS.conversationsMax} conversations — or \`message_limit\` — ${AI_COACH_LIMITS.messagesPerConversationMax} messages), or \`IDEMPOTENCY_KEY_REUSED\`.`,
  },
);

export const aiCoachTooManyErrorSchema = component(
  errorEnvelopeWith(
    z.enum(['AI_RATE_LIMITED', 'AI_QUOTA_EXCEEDED', 'RATE_LIMITED']),
    z.unknown().optional(),
  ),
  {
    id: 'AiCoachTooManyError',
    description:
      '429 `AI_RATE_LIMITED` or `AI_QUOTA_EXCEEDED` (with `Retry-After`; ADR-0062), or the platform `RATE_LIMITED`.',
  },
);

export const aiCoachUnavailableErrorSchema = component(
  errorEnvelopeWith(z.enum(['AI_UNAVAILABLE', 'AI_BUDGET_EXHAUSTED']), z.unknown().optional()),
  {
    id: 'AiCoachUnavailableError',
    description: '503 `AI_UNAVAILABLE` or `AI_BUDGET_EXHAUSTED` (with `Retry-After` when known).',
  },
);

export const aiContentBlockedErrorSchema = component(
  errorEnvelopeWith(z.literal('AI_CONTENT_BLOCKED'), z.unknown().optional()),
  { id: 'AiContentBlockedError', description: '422 `AI_CONTENT_BLOCKED`.' },
);
