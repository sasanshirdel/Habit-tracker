import { describe, expect, it } from 'vitest';
import {
  FAILED_REASON_MAX,
  isoOf,
  payloadKeysOf,
  safeJobId,
  safeJobName,
  sanitizeFailedReason,
} from './admin-jobs.policy.js';

describe('admin jobs view policy (P10-12 part 2, ADR-0093)', () => {
  it('keeps a plain failure reason', () => {
    expect(sanitizeFailedReason('transient failure')).toBe('transient failure');
    expect(sanitizeFailedReason('Job rejected: unknown job')).toBe('Job rejected: unknown job');
  });

  it('returns only the first line (never a stack)', () => {
    expect(sanitizeFailedReason('boom\n    at handler (/app/x.js:1:2)\n    at y')).toBe('boom');
  });

  it('redacts e-mail addresses, URLs, UUIDs, long numbers and secrets', () => {
    const reason =
      'mail to sara.k+1@example.com failed via https://smtp.example.com/send?to=x@y.z ' +
      'user 0190a000-0000-7000-8000-00000000abcd phone +98 912 345 6789 ' +
      'token=abc123 password: hunter2 Authorization: Bearer eyJhbGciOi.payload.sig ' +
      'hash 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08';
    const out = sanitizeFailedReason(reason)!;
    for (const leaked of [
      'sara.k',
      'example.com',
      'smtp',
      '0190a000',
      '912',
      'abc123',
      'hunter2',
      'eyJhbGciOi',
      '9f86d081',
    ]) {
      expect(out).not.toContain(leaked);
    }
    expect(out).toContain('[email]');
    expect(out).toContain('[url]');
    expect(out).toContain('[id]');
    expect(out).toContain('[number]');
    expect(out).toContain('[redacted]');
  });

  it('drops control characters and clips long reasons', () => {
    expect(sanitizeFailedReason('a\u0007b\u001bc')).toBe('a b c');
    const long = sanitizeFailedReason('word '.repeat(200))!;
    expect(Array.from(long).length).toBe(FAILED_REASON_MAX);
    expect(long.endsWith('…')).toBe(true);
  });

  it('answers null for no reason', () => {
    expect(sanitizeFailedReason(undefined)).toBeNull();
    expect(sanitizeFailedReason('   ')).toBeNull();
    expect(sanitizeFailedReason(42)).toBeNull();
  });

  it('lists payload key names only, never values', () => {
    expect(payloadKeysOf({ userId: 'u-1', email: 'a@b.c', token: 'x' })).toEqual([
      'email',
      'token',
      'userId',
    ]);
    expect(payloadKeysOf({ 'bad key': 1, ok: 2 })).toEqual(['ok']);
    expect(payloadKeysOf(['a'])).toEqual([]);
    expect(payloadKeysOf('a@b.c')).toEqual([]);
    expect(payloadKeysOf(null)).toEqual([]);
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, i]));
    expect(payloadKeysOf(many)).toHaveLength(20);
  });

  it('accepts identifier-like job names and ids only', () => {
    expect(safeJobName('identity.verification-email')).toBe('identity.verification-email');
    expect(safeJobName('a b')).toBeNull();
    expect(safeJobName(undefined)).toBeNull();
    expect(safeJobId('42')).toBe('42');
    expect(safeJobId('repeat:sync.idempotency-purge-hourly:1700000000000')).toBe(
      'repeat:sync.idempotency-purge-hourly:1700000000000',
    );
    expect(safeJobId('../x')).toBeNull();
    expect(safeJobId(undefined)).toBeNull();
  });

  it('formats epoch milliseconds', () => {
    expect(isoOf(0)).toBeNull();
    expect(isoOf(undefined)).toBeNull();
    expect(isoOf(Date.UTC(2026, 11, 14))).toBe('2026-12-14T00:00:00.000Z');
  });
});
