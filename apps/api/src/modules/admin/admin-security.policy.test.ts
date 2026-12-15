import { describe, expect, it } from 'vitest';
import { SECURITY_SIGNAL_TYPES } from '../../common/index.js';
import { ADMIN_AUDIT_ACTIONS } from './admin-audit.js';
import {
  ADMIN_SECURITY_AUDIT_ACTIONS,
  ADMIN_SECURITY_EVENT_SOURCES,
  ADMIN_SECURITY_EVENT_TYPES,
  SECURITY_EVENT_TYPES,
  SECURITY_THRESHOLDS,
  adminSecurityTypeOf,
  auditSourcesOf,
  emptySecurityCounts,
  securityDetailOf,
  securityFlags,
} from './admin-security.policy.js';
import { adminSecurityEventsQuerySchema } from './admin-security.schemas.js';

// Unit (backlog P10-13 part 1, ADR-0099): which audit records are security events, the threshold
// flags and the event-list query.

describe('admin security event mapping', () => {
  it('reads only real audit actions, and each (action, outcome) maps to one type', () => {
    for (const action of ADMIN_SECURITY_AUDIT_ACTIONS)
      expect(ADMIN_AUDIT_ACTIONS).toContain(action);
    const seen = new Set<string>();
    for (const type of ADMIN_SECURITY_EVENT_TYPES) {
      for (const source of ADMIN_SECURITY_EVENT_SOURCES[type] as readonly {
        action: string;
        outcome?: string;
      }[]) {
        for (const outcome of source.outcome ? [source.outcome] : ['success', 'refused']) {
          const key = `${source.action}/${outcome}`;
          expect(seen.has(key)).toBe(false);
          seen.add(key);
          expect(adminSecurityTypeOf(source.action, outcome)).toBe(type);
        }
      }
    }
  });

  it.each([
    ['admin.auth.sign_in', 'refused', 'admin_sign_in_failed'],
    ['admin.auth.sign_in', 'success', null],
    ['admin.auth.lockout', 'success', 'admin_lockout'],
    ['admin.mfa.lockout', 'success', 'admin_lockout'],
    ['admin.mfa.verify', 'refused', 'admin_mfa_failed'],
    ['admin.mfa.verify', 'success', null],
    ['admin.mfa.passkey_clone_suspected', 'refused', 'admin_passkey_clone_suspected'],
    ['admin.access.denied', 'refused', 'admin_access_denied'],
    ['admin.admins.role_changed', 'success', 'admin_role_changed'],
    ['admin.admins.role_changed', 'refused', 'admin_management_refused'],
    ['admin.admins.disabled', 'success', 'admin_disabled'],
    ['admin.security.viewed', 'success', null],
    ['admin.users.viewed', 'success', null],
  ])('%s / %s → %s', (action, outcome, type) => {
    expect(adminSecurityTypeOf(action, outcome)).toBe(type);
  });

  it('the view lists admin types then every customer signal type', () => {
    expect(SECURITY_EVENT_TYPES).toEqual([...ADMIN_SECURITY_EVENT_TYPES, ...SECURITY_SIGNAL_TYPES]);
    expect(Object.keys(emptySecurityCounts())).toEqual(SECURITY_EVENT_TYPES);
    expect(auditSourcesOf(['admin_lockout'])).toEqual([
      { action: 'admin.auth.lockout' },
      { action: 'admin.mfa.lockout' },
    ]);
  });

  it('shows only identifier-like reason / purpose from audit details', () => {
    expect(
      securityDetailOf({ reason: 'invalid_credentials', purpose: 'step_up', email: 'a@b.c' }),
    ).toEqual({ reason: 'invalid_credentials', purpose: 'step_up' });
    expect(securityDetailOf({ reason: 'Some free text here' })).toEqual({
      reason: null,
      purpose: null,
    });
    expect(securityDetailOf(null)).toEqual({ reason: null, purpose: null });
  });
});

describe('threshold flags (view only)', () => {
  it('raise a flag at the threshold, not below', () => {
    const counts = emptySecurityCounts();
    counts.admin_sign_in_failed = 9;
    counts.admin_lockout = 1;
    expect(securityFlags(counts)).toEqual([
      { type: 'admin_lockout', count: 1, threshold: 1, windowMinutes: 15 },
    ]);
    counts.admin_sign_in_failed = 10;
    expect(securityFlags(counts).map((f) => f.type)).toEqual([
      'admin_sign_in_failed',
      'admin_lockout',
    ]);
  });

  it('every threshold names a known type with a positive count', () => {
    for (const t of SECURITY_THRESHOLDS) {
      expect(SECURITY_EVENT_TYPES).toContain(t.type);
      expect(t.atLeast).toBeGreaterThan(0);
    }
  });
});

describe('event list query', () => {
  it('defaults and bounds', () => {
    expect(adminSecurityEventsQuerySchema.parse({})).toEqual({ hours: 24, limit: 50 });
    expect(
      adminSecurityEventsQuerySchema.parse({ hours: '2160', limit: '200', type: 'rate_limited' }),
    ).toEqual({ hours: 2160, limit: 200, type: 'rate_limited' });
    for (const bad of [
      { hours: '5' },
      { limit: '0' },
      { limit: '201' },
      { type: 'x' },
      { source: 'x' },
      { extra: '1' },
    ])
      expect(adminSecurityEventsQuerySchema.safeParse(bad).success).toBe(false);
  });
});
