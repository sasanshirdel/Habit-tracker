/**
 * Support tickets as the customer API serves them (backlog P10-11 part 1, ADR-0098):
 * `/api/v1/support/tickets`. A customer sees only their own tickets. Support replies carry no
 * admin identity (`author: 'support'`). Text is plain (render as text, keep line breaks).
 */
export const SUPPORT_CATEGORIES = ['account', 'billing', 'bug', 'feature', 'other'] as const;
export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];

export const SUPPORT_STATUSES = ['open', 'pending', 'resolved', 'closed'] as const;
export type SupportStatus = (typeof SUPPORT_STATUSES)[number];

export interface SupportTicketSummary {
  id: string;
  category: SupportCategory;
  subject: string;
  status: SupportStatus;
  createdAt: string;
  lastMessageAt: string;
}

export interface SupportMessageView {
  id: string;
  /** `user` = you; `support` = the support team (no staff identity is shown). */
  author: 'user' | 'support';
  body: string;
  createdAt: string;
}

export interface SupportTicketView extends SupportTicketSummary {
  /** Oldest first. */
  messages: SupportMessageView[];
}

export interface SupportTicketList {
  /** Newest activity first, at most 100. */
  items: SupportTicketSummary[];
}
