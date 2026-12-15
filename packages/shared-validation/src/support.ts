import { z } from 'zod';
import {
  contentTextProblems,
  normalizeContentBody,
  normalizeContentTitle,
  type ContentTextProblem,
} from './content.js';

/**
 * Support tickets (backlog P10-11 part 1, ADR-0098): the input rules shared by the API, the web
 * support page and the admin console.
 *
 * A ticket has a category, a one-line subject and a thread of plain-text messages. Text follows
 * the same write rules as admin help content (`content.ts`): Unicode NFC, line endings
 * normalised, and anything that looks like an HTML tag, control characters and bidirectional
 * override characters refused. Messages are shown as plain text (React text nodes, line breaks
 * kept) — never parsed as markup, never HTML.
 */

export const SUPPORT_CATEGORY_VALUES = ['account', 'billing', 'bug', 'feature', 'other'] as const;
export type SupportCategoryValue = (typeof SUPPORT_CATEGORY_VALUES)[number];

/**
 * `open` — waiting on support; `pending` — waiting on the customer (support replied);
 * `resolved` — support considers it solved (a customer reply reopens it); `closed` — final (no
 * more replies; the customer opens a new ticket).
 */
export const SUPPORT_STATUS_VALUES = ['open', 'pending', 'resolved', 'closed'] as const;
export type SupportStatusValue = (typeof SUPPORT_STATUS_VALUES)[number];

export const SUPPORT_LIMITS = {
  subjectMaxLength: 160,
  messageMaxLength: 4000,
  /** Newest tickets the customer list answers (no paging in part 1). */
  customerListMax: 100,
  adminListDefault: 25,
  adminListMax: 100,
} as const;

const PROBLEM_MESSAGES: Record<ContentTextProblem, string> = {
  markup_not_allowed: 'HTML-like markup is not allowed; write plain text.',
  control_character: 'Control characters are not allowed.',
  bidi_control: 'Bidirectional override characters are not allowed.',
  line_break_not_allowed: 'A subject is a single line.',
};

function supportText(max: number, multiLine: boolean) {
  return z
    .string()
    .max(max * 2) // stop oversized input before normalising
    .transform((v) => (multiLine ? normalizeContentBody(v) : normalizeContentTitle(v)))
    .pipe(z.string().min(1).max(max))
    .superRefine((value, ctx) => {
      for (const problem of contentTextProblems(value, multiLine)) {
        ctx.addIssue({ code: 'custom', message: PROBLEM_MESSAGES[problem], params: { problem } });
      }
    });
}

/** A ticket subject: one line, 1..160 characters after normalisation. */
export const supportSubjectSchema = supportText(SUPPORT_LIMITS.subjectMaxLength, false);
/** A message: plain text, 1..4000 characters after normalisation (line breaks kept). */
export const supportMessageSchema = supportText(SUPPORT_LIMITS.messageMaxLength, true);
export const supportCategorySchema = z.enum(SUPPORT_CATEGORY_VALUES);
export const supportStatusSchema = z.enum(SUPPORT_STATUS_VALUES);

/**
 * `POST /support/tickets` — a new ticket with its first message. `requestKey` is a UUID the
 * client makes once per attempt: a retry with the same key answers the ticket it already made.
 */
export const supportTicketCreateSchema = z.strictObject({
  category: supportCategorySchema,
  subject: supportSubjectSchema,
  message: supportMessageSchema,
  requestKey: z.uuid(),
});
export type SupportTicketCreateInput = z.input<typeof supportTicketCreateSchema>;
export type SupportTicketCreateRequest = z.output<typeof supportTicketCreateSchema>;

/** `POST /support/tickets/:ticketId/messages` — a reply (same `requestKey` rule). */
export const supportReplySchema = z.strictObject({
  message: supportMessageSchema,
  requestKey: z.uuid(),
});
export type SupportReplyInput = z.input<typeof supportReplySchema>;
export type SupportReplyRequest = z.output<typeof supportReplySchema>;
