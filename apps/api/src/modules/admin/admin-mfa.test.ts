import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { AdminMfaEncryptionKey } from '../../config/admin-mfa-env.js';
import { validateEnv } from '../../config/env.js';
import { openTotpSecret, sealTotpSecret } from './mfa-secret-box.js';
import {
  generateRecoveryCodes,
  hashRecoveryCode,
  normalizeRecoveryCode,
  RECOVERY_CODE_COUNT,
} from './recovery-codes.js';
import {
  base32Decode,
  base32Encode,
  generateTotpSecret,
  hotp,
  totpAt,
  totpProvisioningUri,
  totpStep,
  verifyTotp,
} from './totp.js';

// Unit (backlog P10-03, ADR-0084): TOTP against the RFC 6238 / RFC 4226 test vectors, the replay
// window, recovery codes, the TOTP-secret encryption and the key setting.

/** RFC 6238 Appendix B, SHA-1 seed ("12345678901234567890"), 8 digits. */
const RFC6238_SEED = Buffer.from('12345678901234567890', 'ascii');
const RFC6238_SHA1: ReadonlyArray<[number, string]> = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
];

/** RFC 4226 Appendix D, 6 digits, counters 0…9. */
const RFC4226 = [
  '755224',
  '287082',
  '359152',
  '969429',
  '338314',
  '254676',
  '287922',
  '162583',
  '399871',
  '520489',
];

describe('TOTP (RFC 6238)', () => {
  it('matches the RFC 4226 HOTP vectors', () => {
    RFC4226.forEach((expected, counter) => expect(hotp(RFC6238_SEED, counter)).toBe(expected));
  });

  it('matches the RFC 6238 SHA-1 vectors (30 s steps)', () => {
    for (const [seconds, expected] of RFC6238_SHA1) {
      expect(totpAt(RFC6238_SEED, seconds * 1000, 8)).toBe(expected);
      // The 6-digit code is the same value truncated to 6 digits.
      expect(totpAt(RFC6238_SEED, seconds * 1000)).toBe(expected.slice(2));
    }
    expect(totpStep(59_000)).toBe(1);
    expect(totpStep(1111111109_000)).toBe(0x23523ec);
  });

  it('accepts the current step and one either side, nothing further', () => {
    const now = 1234567890_000;
    const step = totpStep(now);
    for (const delta of [-1, 0, 1]) {
      expect(verifyTotp(RFC6238_SEED, hotp(RFC6238_SEED, step + delta), now, null)).toBe(
        step + delta,
      );
    }
    for (const delta of [-3, -2, 2, 3]) {
      expect(verifyTotp(RFC6238_SEED, hotp(RFC6238_SEED, step + delta), now, null)).toBeNull();
    }
  });

  it('refuses a step at or before the last accepted one (replay)', () => {
    const now = 1234567890_000;
    const step = totpStep(now);
    const code = hotp(RFC6238_SEED, step);
    expect(verifyTotp(RFC6238_SEED, code, now, step - 1)).toBe(step);
    expect(verifyTotp(RFC6238_SEED, code, now, step)).toBeNull();
    expect(verifyTotp(RFC6238_SEED, hotp(RFC6238_SEED, step - 1), now, step)).toBeNull();
    expect(verifyTotp(RFC6238_SEED, hotp(RFC6238_SEED, step + 1), now, step)).toBe(step + 1);
  });

  it('refuses malformed codes', () => {
    const now = 1234567890_000;
    const code = totpAt(RFC6238_SEED, now);
    for (const bad of [
      undefined,
      null,
      123456,
      '',
      '12345',
      '1234567',
      ` ${code}`,
      '12345a',
      '١٢٣٤٥٦',
    ]) {
      expect(verifyTotp(RFC6238_SEED, bad, now, null)).toBeNull();
    }
  });

  it('base32 round-trips and generates 160-bit secrets with a provisioning URI', () => {
    const secret = generateTotpSecret();
    expect(secret).toHaveLength(20);
    expect(base32Encode(secret)).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(base32Encode(secret))).toEqual(secret);
    expect(base32Encode(Buffer.from('foobar'))).toBe('MZXW6YTBOI');
    expect(base32Decode('mzxw6ytboi======')).toEqual(Buffer.from('foobar'));
    expect(base32Decode('not base32!')).toBeNull();
    const uri = new URL(totpProvisioningUri(secret));
    expect(uri.protocol).toBe('otpauth:');
    expect(uri.searchParams.get('secret')).toBe(base32Encode(secret));
    expect(uri.searchParams.get('digits')).toBe('6');
    expect(uri.searchParams.get('period')).toBe('30');
    expect(uri.searchParams.get('algorithm')).toBe('SHA1');
    expect(uri.href).not.toMatch(/@/);
  });
});

describe('recovery codes', () => {
  it('generates ten distinct 80-bit codes in groups of four', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
    for (const code of codes) expect(code).toMatch(/^[a-z2-7]{4}(-[a-z2-7]{4}){3}$/);
  });

  it('normalises case, hyphens and spaces; refuses anything else', () => {
    const [code] = generateRecoveryCodes(1) as [string];
    const canonical = code.replace(/-/g, '').toUpperCase();
    expect(normalizeRecoveryCode(code)).toBe(canonical);
    expect(normalizeRecoveryCode(code.toUpperCase().replace(/-/g, ' '))).toBe(canonical);
    for (const bad of [
      undefined,
      42,
      '',
      'abcd-efgh',
      `${code}-aaaa`,
      'abcd-efgh-ijkl-mno1',
      'x'.repeat(65),
    ]) {
      expect(normalizeRecoveryCode(bad)).toBeNull();
      expect(hashRecoveryCode(bad)).toBeNull();
    }
  });

  it('stores a 32-byte hash that does not contain the code; same code → same hash', () => {
    const [code] = generateRecoveryCodes(1) as [string];
    const hash = hashRecoveryCode(code)!;
    expect(hash).toHaveLength(32);
    expect(Buffer.from(hash)).toEqual(Buffer.from(hashRecoveryCode(code.toUpperCase())!));
    expect(Buffer.from(hash).toString('latin1')).not.toContain(code);
    expect(Buffer.from(hash)).not.toEqual(
      Buffer.from(hashRecoveryCode(generateRecoveryCodes(1)[0])!),
    );
  });
});

describe('TOTP secret encryption at rest', () => {
  const key = new AdminMfaEncryptionKey(Buffer.alloc(32, 7));
  const otherKey = new AdminMfaEncryptionKey(Buffer.alloc(32, 8));
  const admin = '0190a000-0000-7000-8000-000000000001';

  it('round-trips, never stores the plaintext, uses a fresh IV each time', () => {
    const secret = generateTotpSecret();
    const sealed = sealTotpSecret(key, admin, secret);
    expect(sealed[0]).toBe(1);
    expect(Buffer.from(sealed).includes(secret)).toBe(false);
    expect(openTotpSecret(key, admin, sealed)).toEqual(secret);
    expect(Buffer.from(sealTotpSecret(key, admin, secret))).not.toEqual(Buffer.from(sealed));
  });

  it('refuses another key, another admin, tampering and unknown formats', () => {
    const sealed = sealTotpSecret(key, admin, generateTotpSecret());
    expect(openTotpSecret(otherKey, admin, sealed)).toBeNull();
    expect(openTotpSecret(key, '0190a000-0000-7000-8000-000000000002', sealed)).toBeNull();
    const tampered = Buffer.from(sealed);
    tampered[20]! ^= 1;
    expect(openTotpSecret(key, admin, tampered)).toBeNull();
    const versioned = Buffer.from(sealed);
    versioned[0] = 2;
    expect(openTotpSecret(key, admin, versioned)).toBeNull();
    expect(openTotpSecret(key, admin, Buffer.alloc(10))).toBeNull();
  });

  it('the key never prints or serialises', () => {
    expect(String(key)).toBe('[redacted]');
    expect(JSON.stringify({ key })).toBe('{"key":"[redacted]"}');
    expect(inspect(key)).not.toMatch(/7|AAAA/);
  });
});

describe('ADMIN_MFA_ENCRYPTION_KEY', () => {
  const required = {
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379',
  };

  it('is optional, must be base64 of exactly 32 bytes, and is never echoed', () => {
    expect(validateEnv(required).ADMIN_MFA_ENCRYPTION_KEY).toBeUndefined();
    expect(
      validateEnv({ ...required, ADMIN_MFA_ENCRYPTION_KEY: '' }).ADMIN_MFA_ENCRYPTION_KEY,
    ).toBeUndefined();
    const raw = Buffer.alloc(32, 9).toString('base64');
    const key = validateEnv({
      ...required,
      ADMIN_MFA_ENCRYPTION_KEY: raw,
    }).ADMIN_MFA_ENCRYPTION_KEY;
    expect(key?.reveal()).toEqual(Buffer.alloc(32, 9));
    for (const bad of [
      Buffer.alloc(16).toString('base64'),
      Buffer.alloc(33, 1).toString('base64'),
      'not base64!!',
    ]) {
      let message = '';
      try {
        validateEnv({ ...required, ADMIN_MFA_ENCRYPTION_KEY: bad });
      } catch (error) {
        message = String(error);
      }
      expect(message).toMatch(/ADMIN_MFA_ENCRYPTION_KEY/);
      expect(message).not.toContain(bad);
    }
  });
});
