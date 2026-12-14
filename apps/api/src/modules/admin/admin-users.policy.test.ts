import { describe, expect, it } from 'vitest';
import { adminUserActionBodySchema, adminUserListQuerySchema } from './admin-users.schemas.js';
import {
  exactUserQuery,
  maskEmail,
  stateChangeApplies,
  userStatusOf,
  utcDayOf,
} from './admin-users.policy.js';

// Unit (backlog P10-07 part 1, ADR-0094): e-mail masking, exact-match queries, statuses,
// idempotent state changes and the request schemas of admin user management.

describe('maskEmail', () => {
  it('keeps only the first characters and the top-level domain', () => {
    expect(maskEmail('sasan@gmail.com')).toBe('s***@g***.com');
    expect(maskEmail('a@b')).toBe('a***@b***');
    expect(maskEmail('first.last+tag@mail.example.co.uk')).toBe('f***@m***.uk');
    expect(maskEmail('علی@example.ir')).toBe('ع***@e***.ir');
  });

  it('never returns the address or its local part', () => {
    for (const email of ['owner@example.test', 'x.y@z.org', 'longname@domain.io']) {
      const masked = maskEmail(email);
      expect(masked).not.toBe(email);
      expect(masked).not.toContain(email.split('@')[0]!.slice(1));
    }
  });

  it('masks malformed values completely', () => {
    expect(maskEmail('no-at-sign')).toBe('***');
    expect(maskEmail('@example.com')).toBe('***');
    expect(maskEmail('user@')).toBe('***');
  });
});

describe('exactUserQuery', () => {
  it('reads an account id (lower-cased) or an e-mail address, never a pattern', () => {
    expect(exactUserQuery(' 0190A000-0000-7000-8000-00000000ABCD ')).toEqual({
      kind: 'id',
      id: '0190a000-0000-7000-8000-00000000abcd',
    });
    expect(exactUserQuery('Someone@Example.test')).toEqual({
      kind: 'email',
      email: 'Someone@Example.test',
    });
  });
});

describe('statuses and state changes', () => {
  it('derives the status from suspended_at', () => {
    expect(userStatusOf({ suspendedAt: null })).toBe('active');
    expect(userStatusOf({ suspendedAt: new Date() })).toBe('suspended');
  });

  it('a repeat of suspend or restore changes nothing', () => {
    expect(stateChangeApplies('suspend', 'active')).toBe(true);
    expect(stateChangeApplies('suspend', 'suspended')).toBe(false);
    expect(stateChangeApplies('restore', 'suspended')).toBe(true);
    expect(stateChangeApplies('restore', 'active')).toBe(false);
  });

  it('gives the UTC day of the last activity', () => {
    expect(utcDayOf(new Date('2027-01-05T23:59:59.999Z'))).toBe('2027-01-05');
    expect(utcDayOf(null)).toBeNull();
  });
});

describe('request schemas', () => {
  it('accepts exact ids and e-mail addresses only, with paging and a status', () => {
    expect(adminUserListQuerySchema.parse({}).limit).toBe(50);
    expect(
      adminUserListQuerySchema.parse({ q: 'a@b.c', status: 'suspended', limit: '10' }),
    ).toEqual({ q: 'a@b.c', status: 'suspended', limit: 10 });
    expect(adminUserListQuerySchema.safeParse({ q: 'sasan' }).success).toBe(false);
    expect(adminUserListQuerySchema.safeParse({ q: 'ab' }).success).toBe(false);
    expect(adminUserListQuerySchema.safeParse({ status: 'deleted' }).success).toBe(false);
    expect(adminUserListQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
    expect(adminUserListQuerySchema.safeParse({ name: 'x' }).success).toBe(false);
  });

  it('every write needs a reason and a request key', () => {
    const requestKey = '0190a000-0000-7000-8000-00000000abcd';
    expect(
      adminUserActionBodySchema.safeParse({ reason: 'Abuse report #12', requestKey }).success,
    ).toBe(true);
    expect(adminUserActionBodySchema.safeParse({ requestKey }).success).toBe(false);
    expect(adminUserActionBodySchema.safeParse({ reason: 'ok', requestKey }).success).toBe(false);
    expect(adminUserActionBodySchema.safeParse({ reason: 'Valid reason' }).success).toBe(false);
    expect(
      adminUserActionBodySchema.safeParse({ reason: 'bad\u0007reason', requestKey }).success,
    ).toBe(false);
  });
});
