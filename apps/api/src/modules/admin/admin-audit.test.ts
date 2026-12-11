import { describe, expect, it } from 'vitest';
import {
  ADMIN_AUDIT_ACTIONS,
  REDACTED,
  auditRequestContext,
  ipNetworkPrefix,
  isSecretKey,
  looksLikeSecret,
  redactAuditPayload,
} from './admin-audit.js';
import {
  runWithRequestContext,
  setRequestAdminSession,
  setRequestClient,
} from '../../common/request/request-context.js';
import { generateRecoveryCodes } from './recovery-codes.js';
import { generateEnrolmentToken } from './enrolment-token.js';

// Unit (backlog P10-05, ADR-0087): the admin audit log's redaction guard, client-address
// minimisation and request context.

describe('admin audit actions', () => {
  it('are unique and match the database CHECK on action names', () => {
    expect(new Set(ADMIN_AUDIT_ACTIONS).size).toBe(ADMIN_AUDIT_ACTIONS.length);
    for (const action of ADMIN_AUDIT_ACTIONS) {
      expect(action).toMatch(/^admin(\.[a-z][a-z0-9_]*){1,4}$/);
      expect(action.length).toBeLessThanOrEqual(100);
    }
  });
});

describe('redaction guard', () => {
  it.each([
    'password',
    'newPassword',
    'password_hash',
    'token',
    'enrolmentToken',
    'session_token',
    'code',
    'totpCode',
    'recoveryCodes',
    'otp',
    'secret',
    'clientSecret',
    'apiKey',
    'privateKey',
    'cookie',
    'csrfToken',
    'authorization',
    'totpSecretCiphertext',
    'pin',
  ])('treats key %s as secret', (key) => {
    expect(isSecretKey(key)).toBe(true);
  });

  it.each(['reason', 'method', 'factor', 'role', 'from', 'to', 'ttlMinutes', 'pid', 'permission'])(
    'keeps key %s',
    (key) => {
      expect(isSecretKey(key)).toBe(false);
    },
  );

  it('recognises credential-shaped values whatever the key', () => {
    expect(looksLikeSecret(generateEnrolmentToken())).toBe(true);
    for (const code of generateRecoveryCodes()) expect(looksLikeSecret(code)).toBe(true);
    expect(looksLikeSecret('123456')).toBe(true);
    expect(looksLikeSecret('$argon2id$v=19$m=19456,t=2,p=1$abc$def')).toBe(true);
    expect(looksLikeSecret('otpauth://totp/Habit:a?secret=ABC')).toBe(true);
    expect(looksLikeSecret('Bearer abc')).toBe(true);
    expect(looksLikeSecret('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP')).toBe(true);
    // Ordinary values stay.
    expect(looksLikeSecret('0190a000-0000-7000-8000-00000000abcd')).toBe(false);
    expect(looksLikeSecret('payments.providers.write')).toBe(false);
    expect(looksLikeSecret('/api/v1/admin/audit-events')).toBe(false);
    expect(looksLikeSecret('/api/v1/admin/admins/:id/role')).toBe(false);
    expect(looksLikeSecret('invalid_credentials')).toBe(false);
    expect(looksLikeSecret('support_admin')).toBe(false);
  });

  it('redacts, clips and flattens a payload', () => {
    const out = redactAuditPayload({
      reason: 'invalid_code',
      password: 'p',
      note: 'word '.repeat(100),
      token: 'abc',
      value: 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3',
      nested: { password: 'p' },
      list: ['a'],
      count: 3,
      bad: Number.NaN,
      flag: true,
      none: null,
      ['line\nbreak']: 'a\u0000b',
    });
    expect(out).toEqual({
      reason: 'invalid_code',
      password: REDACTED,
      note: 'word '.repeat(40),
      token: REDACTED,
      value: REDACTED,
      nested: null,
      list: null,
      count: 3,
      bad: null,
      flag: true,
      none: null,
      'line break': 'a b',
    });
    expect(redactAuditPayload(null)).toEqual({});
    expect(redactAuditPayload(['a'])).toEqual({});
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${i}`, i]));
    expect(Object.keys(redactAuditPayload(many))).toHaveLength(32);
  });
});

describe('client address minimisation', () => {
  it.each([
    ['203.0.113.77', '203.0.113.0/24'],
    ['::ffff:198.51.100.9', '198.51.100.0/24'],
    ['2001:db8:abcd:12::1', '2001:db8:abcd::/48'],
    ['2001:0db8:0001:0000:0000:0000:0000:0001', '2001:db8:1::/48'],
    ['::1', '0:0:0::/48'],
    ['fe80::1%eth0', 'fe80:0:0::/48'],
    ['64:ff9b::192.0.2.1', '64:ff9b:0::/48'],
  ])('%s → %s', (ip, prefix) => {
    expect(ipNetworkPrefix(ip)).toBe(prefix);
  });

  it.each([null, undefined, '', 'not-an-ip', '999.1.1.1', '1.2.3'])('%j → null', (ip) => {
    expect(ipNetworkPrefix(ip)).toBeNull();
  });
});

describe('request context', () => {
  it('reads the request id, minimised client and clipped user agent', () => {
    runWithRequestContext({ requestId: 'req-12345678' }, () => {
      setRequestClient({ ip: '192.0.2.200', userAgent: `UA ${'y'.repeat(400)}` });
      setRequestAdminSession({ adminId: 'a', sessionId: 's' });
      const context = auditRequestContext();
      expect(context.requestId).toBe('req-12345678');
      expect(context.ipPrefix).toBe('192.0.2.0/24');
      expect(context.userAgent).toHaveLength(256);
    });
  });

  it('is empty outside a request', () => {
    expect(auditRequestContext()).toEqual({ requestId: null, ipPrefix: null, userAgent: null });
  });
});
