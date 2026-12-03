import { z } from 'zod';
import { multiLineText, singleLineText } from './habits.js';

/**
 * Input rules of the AI coach (backlog P7-03, ADR-0063), shared by the API and the web settings.
 * The limits repeat `@habit/shared-types` `AI_COACH_LIMITS` (a test in the API keeps them equal).
 */
export const AI_COACH_VALIDATION_LIMITS = {
  titleMaxLength: 120,
  messageMaxLength: 4000,
} as const;

const L = AI_COACH_VALIDATION_LIMITS;

/** The six context-source toggles; in `PUT /ai/settings` each is optional (omitted = unchanged). */
export const aiContextSourcesPatchSchema = z
  .strictObject({
    habits: z.boolean(),
    tasksGoals: z.boolean(),
    focus: z.boolean(),
    insights: z.boolean(),
    mood: z.boolean(),
    journal: z.boolean(),
  })
  .partial();

/**
 * `PUT /ai/settings`: turning the coach on needs `consent: true` (recorded with its time); turning
 * it off may also delete every conversation (`deleteHistory`). Source toggles change any time.
 */
export const aiSettingsSaveSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    consent: z.boolean().optional(),
    deleteHistory: z.boolean().optional(),
    sources: aiContextSourcesPatchSchema.optional(),
  })
  .superRefine((s, ctx) => {
    if (s.enabled === true && s.consent !== true) {
      ctx.addIssue({ code: 'custom', path: ['consent'], message: 'Turning on needs consent' });
    }
    if (s.deleteHistory === true && s.enabled !== false) {
      ctx.addIssue({ code: 'custom', path: ['deleteHistory'], message: 'Only when turning off' });
    }
    if (s.enabled === undefined && s.sources === undefined) {
      ctx.addIssue({ code: 'custom', path: [], message: 'Nothing to change' });
    }
  });
export type AiSettingsSaveInput = z.input<typeof aiSettingsSaveSchema>;
export type AiSettingsSaveRequest = z.output<typeof aiSettingsSaveSchema>;

/** Conversation title, 1..120 characters on one line; `null` clears it. */
export const aiConversationTitleSchema = singleLineText(L.titleMaxLength).nullable();

/** `POST /ai/conversations`: an optional title; the locale defaults to the profile's. */
export const aiConversationCreateSchema = z.strictObject({
  title: aiConversationTitleSchema.optional().transform((v) => v ?? null),
  locale: z.enum(['en', 'fa']).optional(),
});
export type AiConversationCreateInput = z.input<typeof aiConversationCreateSchema>;
export type AiConversationCreateRequest = z.output<typeof aiConversationCreateSchema>;

/** `PATCH /ai/conversations/{id}`: rename or archive. */
export const aiConversationUpdateSchema = z
  .strictObject({
    title: aiConversationTitleSchema.optional(),
    archived: z.boolean().optional(),
  })
  .refine((r) => Object.keys(r).length > 0, { message: 'Nothing to change' });
export type AiConversationUpdateInput = z.input<typeof aiConversationUpdateSchema>;
export type AiConversationUpdateRequest = z.output<typeof aiConversationUpdateSchema>;

/**
 * `POST /ai/conversations/{id}/messages`: the user's message (1..4000 characters, line breaks
 * kept) and an optional idempotency id — a retried send with the same id is refused, never
 * charged twice.
 */
export const aiMessageSendSchema = z.strictObject({
  content: multiLineText(L.messageMaxLength, false).pipe(z.string()),
  requestId: z.uuid().optional(),
});
export type AiMessageSendInput = z.input<typeof aiMessageSendSchema>;
export type AiMessageSendRequest = z.output<typeof aiMessageSendSchema>;

/** `GET /ai/tool-actions` (P7-04, ADR-0064): filter by status and/or conversation. */
export const aiToolActionListQuerySchema = z.strictObject({
  status: z.enum(['proposed', 'confirmed', 'executed', 'failed', 'rejected', 'expired']).optional(),
  conversationId: z.uuid().optional(),
});
export type AiToolActionListQueryInput = z.input<typeof aiToolActionListQuerySchema>;
export type AiToolActionListQuery = z.output<typeof aiToolActionListQuerySchema>;
