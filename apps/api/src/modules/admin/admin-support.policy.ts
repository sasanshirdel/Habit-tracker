import { categoryOf, statusOf } from '../support/index.js';
import type { AdminAuditPayload } from './admin-audit.js';
import type {
  AdminSupportMessageView,
  AdminSupportTicketSummary,
  AdminSupportTicketView,
} from './admin-support.schemas.js';
import { maskEmail } from './admin-users.policy.js';

/**
 * Pure parts of support ticket administration (backlog P10-11 part 1, ADR-0098): the admin views
 * of a ticket and its messages (e-mail masked unless the role may read it) and the audit snapshot
 * of a ticket's state. Unit-tested without Nest. Message text never goes into the audit log.
 */

export interface AdminTicketRow {
  readonly id: string;
  readonly userId: string;
  readonly category: string;
  readonly subject: string;
  readonly status: string;
  readonly assignedAdminId: string | null;
  readonly createdAt: Date;
  readonly lastMessageAt: Date;
  readonly user: { readonly email: string };
}

export interface AdminMessageRow {
  readonly id: string;
  readonly authorType: string;
  readonly authorAdminId: string | null;
  readonly body: string;
  readonly createdAt: Date;
}

export function adminTicketSummary(
  row: AdminTicketRow,
  viewer: { readonly adminId: string; readonly fullEmail: boolean },
): AdminSupportTicketSummary {
  return {
    id: row.id,
    category: categoryOf(row.category),
    subject: row.subject,
    status: statusOf(row.status),
    userId: row.userId,
    email: viewer.fullEmail ? row.user.email : maskEmail(row.user.email),
    emailMasked: !viewer.fullEmail,
    assignedAdminId: row.assignedAdminId,
    assignedToMe: row.assignedAdminId !== null && row.assignedAdminId === viewer.adminId,
    createdAt: row.createdAt.toISOString(),
    lastMessageAt: row.lastMessageAt.toISOString(),
  };
}

export function adminMessageView(row: AdminMessageRow, viewerId: string): AdminSupportMessageView {
  const admin = row.authorType === 'admin';
  return {
    id: row.id,
    author: admin ? 'admin' : 'user',
    authorAdminId: admin ? row.authorAdminId : null,
    mine: admin && row.authorAdminId === viewerId,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
  };
}

export function adminTicketView(
  row: AdminTicketRow & { readonly messages: readonly AdminMessageRow[] },
  viewer: { readonly adminId: string; readonly fullEmail: boolean },
): AdminSupportTicketView {
  return {
    ...adminTicketSummary(row, viewer),
    messages: [...row.messages]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .map((m) => adminMessageView(m, viewer.adminId)),
  };
}

/** A ticket's state for the audit record's `before` / `after` (no subject, no text). */
export function ticketAuditState(row: {
  readonly status: string;
  readonly assignedAdminId: string | null;
}): AdminAuditPayload {
  return { status: statusOf(row.status), assignedAdminId: row.assignedAdminId };
}
