import { describe, expect, it } from 'vitest';
import { canOpen, visibleNavItems } from './nav';

const keys = (permissions: string[]) => visibleNavItems(permissions).map((item) => item.key);

describe('permission-gated navigation', () => {
  it('shows every section to a role with admins.read, audit.read and system.read', () => {
    expect(keys(['admins.read', 'audit.read', 'system.read', 'dashboard.read'])).toEqual([
      'overview',
      'admins',
      'audit',
      'system',
      'security',
    ]);
  });

  it('shows System settings only with system.read (P10-12)', () => {
    expect(keys(['system.read'])).toEqual(['overview', 'system', 'security']);
    expect(canOpen('/system', ['system.read'])).toBe(true);
    expect(canOpen('/system', ['audit.read'])).toBe(false);
  });

  it('hides admin management and the audit log from a role without them (e.g. an analyst)', () => {
    expect(keys(['dashboard.read', 'plans.read'])).toEqual(['overview', 'billing', 'security']);
    expect(keys(['dashboard.read'])).toEqual(['overview', 'security']);
  });

  it('opens Billing with any one of its read permissions (P10-08)', () => {
    for (const permission of ['plans.read', 'subscriptions.read', 'payments.read']) {
      expect(keys([permission])).toContain('billing');
      expect(canOpen('/billing', [permission])).toBe(true);
    }
    expect(canOpen('/billing', ['coupons.read', 'dashboard.read'])).toBe(false);
    expect(keys(['content.read'])).not.toContain('billing');
  });

  it('shows Users only with users.read (P10-07), never to an analyst or content admin', () => {
    expect(keys(['users.read', 'dashboard.read'])).toEqual(['overview', 'users', 'security']);
    expect(canOpen('/users', ['users.read'])).toBe(true);
    expect(canOpen('/users', ['dashboard.read', 'plans.read', 'content.read'])).toBe(false);
    expect(keys(['admins.read', 'audit.read', 'users.read'])).toEqual([
      'overview',
      'admins',
      'audit',
      'users',
      'security',
    ]);
  });

  it('shows the AI console only with ai.read (P10-09): analysts yes, billing / support no', () => {
    expect(
      keys(['dashboard.read', 'plans.read', 'coupons.read', 'ai.read', 'content.read']),
    ).toEqual(['overview', 'billing', 'ai', 'content', 'security']);
    expect(canOpen('/ai', ['ai.read'])).toBe(true);
    expect(canOpen('/ai', ['users.read', 'payments.read'])).toBe(false);
  });

  it('shows Content only with content.read (P10-10): content / support / analyst yes, billing no', () => {
    expect(keys(['content.read'])).toEqual(['overview', 'content', 'security']);
    expect(keys(['content.read', 'content.write', 'content.publish'])).toEqual([
      'overview',
      'content',
      'security',
    ]);
    expect(canOpen('/content', ['content.read'])).toBe(true);
    expect(canOpen('/content', ['content.write', 'content.publish', 'plans.read'])).toBe(false);
  });

  it('shows Support only with support.tickets.read (P10-11): support / super / owner, not others', () => {
    expect(keys(['support.tickets.read', 'support.tickets.reply'])).toEqual([
      'overview',
      'support',
      'security',
    ]);
    expect(
      keys([
        'dashboard.read',
        'users.read',
        'users.suspend',
        'users.support_access',
        'subscriptions.read',
        'support.tickets.read',
        'support.tickets.reply',
        'content.read',
      ]),
    ).toEqual(['overview', 'users', 'billing', 'content', 'support', 'security']);
    expect(canOpen('/support', ['support.tickets.read'])).toBe(true);
    expect(canOpen('/support', ['support.tickets.reply', 'users.read', 'content.read'])).toBe(
      false,
    );
    expect(keys(['content.read', 'ai.read', 'plans.read'])).not.toContain('support');
  });

  it('shows Security monitoring only with security.read (P10-13): owner / super admin, not others', () => {
    expect(keys(['security.read'])).toEqual(['overview', 'monitoring', 'security']);
    expect(keys(['system.read', 'security.read', 'audit.read'])).toEqual([
      'overview',
      'audit',
      'system',
      'monitoring',
      'security',
    ]);
    expect(canOpen('/monitoring', ['security.read'])).toBe(true);
    expect(canOpen('/monitoring', ['system.read', 'audit.read', 'users.read'])).toBe(false);
    expect(keys(['support.tickets.read', 'content.read', 'plans.read', 'ai.read'])).not.toContain(
      'monitoring',
    );
  });

  it('shows only the self-service sections for no permissions at all', () => {
    expect(keys([])).toEqual(['overview', 'security']);
  });

  it('refuses a page whose permission the role lacks, including sub-paths', () => {
    expect(canOpen('/audit', ['admins.read'])).toBe(false);
    expect(canOpen('/admins/123', [])).toBe(false);
    expect(canOpen('/admins', ['admins.read'])).toBe(true);
    expect(canOpen('/', [])).toBe(true);
    expect(canOpen('/security', [])).toBe(true);
    expect(canOpen('/auditx', [])).toBe(true); // not a gated section (404 page)
  });
});
