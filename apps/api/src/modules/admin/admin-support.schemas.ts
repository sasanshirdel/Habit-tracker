import {
  SUPPORT_LIMITS,
  supportMessageSchema,
  supportStatusSchema,
  type SupportCategoryValue,
  type SupportStatusValue,
} from '@habit/shared-validation';
import { z } from 'zod';

/**
 * Support ticket administration (backlog P10-11 part 1, ADR-0098) under `/api/v1/admin/support`.
 * Not in the OpenAPI document (ADR-0005). Every write carries a per-attempt UUID `requestKey` (a
 * retry with the same key changes nothing and answers `changed: false`). Message text follows the
 * customer rules of `@habit/shared-validation` (plain text; no markup, control or bidi characters).
 */

export const adminSupportTicketIdParamSchema = z.uuid();

/** `GET /admin/support/tickets` — the queue, newest ticket first (keyset cursor = last id). */
export const adminSupportListQuerySchema = z.strictObject({
  status: supportStatusSchema.optional(),
  /** `me` = assigned to the signed-in admin; `unassigned` = nobody's. */
  assigned: z.enum(['me', 'unassigned']).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(SUPPORT_LIMITS.adminListMax)
    .default(SUPPORT_LIMITS.adminListDefault),
});
export type AdminSupportListQuery = z.output<typeof adminSupportListQuerySchema>;

/** `POST /admin/support/tickets/:id/reply` — a support reply shown to the customer. */
export const adminSupportReplyBodySchema = z.strictObject({
  message: supportMessageSchema,
  requestKey: z.uuid(),
});
export type AdminSupportReplyInput = z.output<typeof adminSupportReplyBodySchema>;

/** `POST /admin/support/tickets/:id/status`. */
export const adminSupportStatusBodySchema = z.strictObject({
  status: supportStatusSchema,
  requestKey: z.uuid(),
});
export type AdminSupportStatusInput = z.output<typeof adminSupportStatusBodySchema>;

/** `POST /admin/support/tickets/:id/assign` — take the ticket (`me`) or release it (`nobody`). */
export const adminSupportAssignBodySchema = z.strictObject({
  to: z.enum(['me', 'nobody']),
  requestKey: z.uuid(),
});
export type AdminSupportAssignInput = z.output<typeof adminSupportAssignBodySchema>;

export interface AdminSupportTicketSummary {
  id: string;
  category: SupportCategoryValue;
  subject: string;
  status: SupportStatusValue;
  /** The customer account (an id; the admin user views need `users.read`). */
  userId: string;
  /** Masked (`j***@e***.com`) unless the admin's role holds `users.email.read`. */
  email: string;
  emailMasked: boolean;
  assignedAdminId: string | null;
  assignedToMe: boolean;
  createdAt: string;
  lastMessageAt: string;
}

export interface AdminSupportMessageView {
  id: string;
  /** `user` = the customer; `admin` = a support reply. */
  author: 'user' | 'admin';
  /** The replying admin's id (`admin` only; null when that identity was removed). */
  authorAdminId: string | null;
  mine: boolean;
  body: string;
  createdAt: string;
}

export interface AdminSupportTicketView extends AdminSupportTicketSummary {
  /** Oldest first. */
  messages: AdminSupportMessageView[];
}

export interface AdminSupportListResponse {
  items: AdminSupportTicketSummary[];
  nextCursor: string | null;
}

export interface AdminSupportWriteResponse {
  /** `false` when the request key was already used or the ticket was already in that state. */
  changed: boolean;
  ticket: AdminSupportTicketView;
}
