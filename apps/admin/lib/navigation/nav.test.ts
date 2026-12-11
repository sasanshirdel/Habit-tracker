import { describe, expect, it } from 'vitest';
import { canOpen, visibleNavItems } from './nav';

const keys = (permissions: string[]) => visibleNavItems(permissions).map((item) => item.key);

describe('permission-gated navigation', () => {
  it('shows every section to a role with admins.read and audit.read', () => {
    expect(keys(['admins.read', 'audit.read', 'dashboard.read'])).toEqual([
      'overview',
      'admins',
      'audit',
      'security',
    ]);
  });

  it('hides admin management and the audit log from a role without them (e.g. an analyst)', () => {
    expect(keys(['dashboard.read', 'plans.read'])).toEqual(['overview', 'security']);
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
