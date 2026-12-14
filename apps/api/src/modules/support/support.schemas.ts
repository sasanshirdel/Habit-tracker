import { SUPPORT_CATEGORIES, SUPPORT_STATUSES } from '@habit/shared-types';
import {
  SUPPORT_LIMITS,
  supportReplySchema,
  supportTicketCreateSchema,
} from '@habit/shared-validation';
import { z } from 'zod';
import { component } from '../../openapi/index.js';

/**
 * Schemas of the customer support routes (backlog P10-11 part 1, ADR-0098). Request rules come
 * from `@habit/shared-validation`; response schemas mirror `@habit/shared-types`.
 */

const instant = (description: string) => z.iso.datetime().meta({ description });

export const supportTicketIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your support tickets.' });

export const supportTicketCreateBodySchema = supportTicketCreateSchema.meta({
  description: `A new ticket: \`category\`, a one-line \`subject\` (1..${SUPPORT_LIMITS.subjectMaxLength}) and the first \`message\` (plain text, 1..${SUPPORT_LIMITS.messageMaxLength}; no HTML-like markup, control or bidi override characters). \`requestKey\`: a UUID made once per attempt — a retry with the same key answers the same ticket.`,
});

export const supportReplyBodySchema = supportReplySchema.meta({
  description: `A reply (plain text, 1..${SUPPORT_LIMITS.messageMaxLength}). \`requestKey\` as for a new ticket.`,
});

const summaryShape = {
  id: z.uuid(),
  category: z.enum(SUPPORT_CATEGORIES),
  subject: z.string().max(SUPPORT_LIMITS.subjectMaxLength),
  status: z.enum(SUPPORT_STATUSES).meta({
    description:
      '`open` (waiting on support), `pending` (waiting on you), `resolved` (a reply reopens it), `closed` (final).',
  }),
  createdAt: instant('Opened (UTC).'),
  lastMessageAt: instant('Last message (UTC).'),
};

export const supportTicketSummarySchema = component(z.strictObject(summaryShape), {
  id: 'SupportTicketSummary',
  description: 'One of your support tickets, without its messages.',
});

export const supportMessageSchema = component(
  z.strictObject({
    id: z.uuid(),
    author: z
      .enum(['user', 'support'])
      .meta({ description: '`user` = you; `support` = the support team (no staff identity).' }),
    body: z.string().max(SUPPORT_LIMITS.messageMaxLength).meta({
      description: 'Plain text (line breaks kept). Never HTML; render as text.',
    }),
    createdAt: instant('Sent (UTC).'),
  }),
  { id: 'SupportMessage', description: 'One message of a support ticket.' },
);

export const supportTicketSchema = component(
  z.strictObject({ ...summaryShape, messages: z.array(supportMessageSchema) }),
  {
    id: 'SupportTicket',
    description: 'One of your support tickets with its messages, oldest first.',
  },
);

export const supportTicketListSchema = component(
  z.strictObject({ items: z.array(supportTicketSummarySchema) }),
  {
    id: 'SupportTicketList',
    description: `Your support tickets, newest activity first (at most ${SUPPORT_LIMITS.customerListMax}).`,
  },
);
