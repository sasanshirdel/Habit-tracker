import { describe, expect, it } from 'vitest';
import { adminTicketView, ticketAuditState } from './admin-support.policy.js';

// Support ticket administration (P10-11 part 1, ADR-0098): admin views and audit snapshots.
describe('admin support policy', () => {
  const at = (s: string) => new Date(`2027-01-20T${s}:00.000Z`);
  const row = {
    id: 't1',
    userId: 'u1',
    category: 'billing',
    subject: 'Charged twice',
    status: 'open',
    assignedAdminId: 'a1',
    createdAt: at('10:00'),
    lastMessageAt: at('11:00'),
    user: { email: 'jane.doe@example.com' },
    messages: [
      {
        id: 'm2',
        authorType: 'admin',
        authorAdminId: 'a1',
        body: 'Checking.',
        createdAt: at('11:00'),
      },
      { id: 'm1', authorType: 'user', authorAdminId: null, body: 'Help', createdAt: at('10:00') },
    ],
  };

  it('masks the e-mail unless the role may read it', () => {
    const masked = adminTicketView(row, { adminId: 'a2', fullEmail: false });
    expect(masked.email).not.toBe('jane.doe@example.com');
    expect(masked.email).not.toContain('jane.doe');
    expect(masked.emailMasked).toBe(true);
    expect(masked.assignedToMe).toBe(false);
    const full = adminTicketView(row, { adminId: 'a1', fullEmail: true });
    expect(full.email).toBe('jane.doe@example.com');
    expect(full.emailMasked).toBe(false);
    expect(full.assignedToMe).toBe(true);
  });

  it('orders the thread and marks the viewer’s own replies', () => {
    const view = adminTicketView(row, { adminId: 'a1', fullEmail: false });
    expect(view.messages.map((m) => [m.id, m.author, m.mine, m.authorAdminId])).toEqual([
      ['m1', 'user', false, null],
      ['m2', 'admin', true, 'a1'],
    ]);
  });

  it('audits status and assignee only — never the subject or text', () => {
    expect(ticketAuditState(row)).toEqual({ status: 'open', assignedAdminId: 'a1' });
  });
});
