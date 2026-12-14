import type {
  SupportCategory,
  SupportMessageView,
  SupportStatus,
  SupportTicketSummary,
  SupportTicketView,
} from '@habit/shared-types';
import { SUPPORT_CATEGORIES, SUPPORT_STATUSES } from '@habit/shared-types';

/**
 * Pure parts of support tickets (backlog P10-11 part 1, ADR-0098): the customer views of a ticket
 * and its messages, and the status rules of a reply. Unit-tested without Nest; the admin views
 * reuse them.
 */

export interface SupportTicketRow {
  readonly id: string;
  readonly category: string;
  readonly subject: string;
  readonly status: string;
  readonly createdAt: Date;
  readonly lastMessageAt: Date;
}

export interface SupportMessageRow {
  readonly id: string;
  readonly authorType: string;
  readonly body: string;
  readonly createdAt: Date;
}

export function statusOf(value: string): SupportStatus {
  return (SUPPORT_STATUSES as readonly string[]).includes(value)
    ? (value as SupportStatus)
    : 'closed'; // an unknown value is treated as final (fail closed: no replies)
}

export function categoryOf(value: string): SupportCategory {
  return (SUPPORT_CATEGORIES as readonly string[]).includes(value)
    ? (value as SupportCategory)
    : 'other';
}

export function ticketSummary(row: SupportTicketRow): SupportTicketSummary {
  return {
    id: row.id,
    category: categoryOf(row.category),
    subject: row.subject,
    status: statusOf(row.status),
    createdAt: row.createdAt.toISOString(),
    lastMessageAt: row.lastMessageAt.toISOString(),
  };
}

/** A message as the customer sees it: a support reply is `support`, never a staff identity. */
export function customerMessageView(row: SupportMessageRow): SupportMessageView {
  return {
    id: row.id,
    author: row.authorType === 'user' ? 'user' : 'support',
    body: row.body,
    createdAt: row.createdAt.toISOString(),
  };
}

export function customerTicketView(
  row: SupportTicketRow & { readonly messages: readonly SupportMessageRow[] },
): SupportTicketView {
  return {
    ...ticketSummary(row),
    messages: [...row.messages]
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
      .map(customerMessageView),
  };
}

/**
 * The status after a customer reply: any non-final ticket goes back to `open` (waiting on
 * support) — a reply to a `resolved` ticket reopens it. `closed` is final: `null` = refused.
 */
export function statusAfterCustomerReply(status: string): SupportStatus | null {
  return statusOf(status) === 'closed' ? null : 'open';
}

/**
 * The status after a support reply: `open` → `pending` (waiting on the customer); `pending` and
 * `resolved` stay; `closed` is final: `null` = refused.
 */
export function statusAfterAdminReply(status: string): SupportStatus | null {
  const current = statusOf(status);
  if (current === 'closed') return null;
  return current === 'open' ? 'pending' : current;
}
