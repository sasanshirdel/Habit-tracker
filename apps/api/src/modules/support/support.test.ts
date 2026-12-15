import { describe, expect, it } from 'vitest';
import {
  customerTicketView,
  statusAfterAdminReply,
  statusAfterCustomerReply,
  statusOf,
} from './support.policy.js';

// Support tickets (P10-11 part 1, ADR-0098): customer views and reply status rules.
describe('support ticket policy', () => {
  const at = (s: string) => new Date(`2027-01-20T${s}:00.000Z`);
  const ticket = {
    id: 't1',
    category: 'bug',
    subject: 'Streak reset',
    status: 'pending',
    createdAt: at('10:00'),
    lastMessageAt: at('11:00'),
    messages: [
      { id: 'm2', authorType: 'admin', body: 'We are looking.', createdAt: at('11:00') },
      { id: 'm1', authorType: 'user', body: 'It reset.', createdAt: at('10:00') },
    ],
  };

  it('shows the thread oldest first and never a staff identity', () => {
    const view = customerTicketView(ticket);
    expect(view.messages.map((m) => [m.id, m.author])).toEqual([
      ['m1', 'user'],
      ['m2', 'support'],
    ]);
    expect(JSON.stringify(view)).not.toMatch(/admin/i);
    expect(view.status).toBe('pending');
    expect(view.lastMessageAt).toBe('2027-01-20T11:00:00.000Z');
  });

  it('a customer reply reopens any non-final ticket; closed is final', () => {
    expect(statusAfterCustomerReply('open')).toBe('open');
    expect(statusAfterCustomerReply('pending')).toBe('open');
    expect(statusAfterCustomerReply('resolved')).toBe('open');
    expect(statusAfterCustomerReply('closed')).toBeNull();
  });

  it('a support reply moves open to pending, keeps the rest, refuses closed', () => {
    expect(statusAfterAdminReply('open')).toBe('pending');
    expect(statusAfterAdminReply('pending')).toBe('pending');
    expect(statusAfterAdminReply('resolved')).toBe('resolved');
    expect(statusAfterAdminReply('closed')).toBeNull();
  });

  it('treats an unknown status as closed (fail closed)', () => {
    expect(statusOf('weird')).toBe('closed');
    expect(statusAfterCustomerReply('weird')).toBeNull();
  });
});
