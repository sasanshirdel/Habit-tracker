/**
 * Public surface of the support feature module (ADR-0006: other code imports only this file).
 *
 * P10-11 part 1 (ADR-0098): customer support tickets under `/support/tickets` and the `support`
 * export section; the pure view and status rules the admin console reuses.
 */
export { SupportModule } from './support.module.js';
export {
  categoryOf,
  statusAfterAdminReply,
  statusOf,
  ticketSummary,
  type SupportMessageRow,
  type SupportTicketRow,
} from './support.policy.js';
