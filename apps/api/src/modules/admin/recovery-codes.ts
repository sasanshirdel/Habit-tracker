import { createHash, randomBytes } from 'node:crypto';
import { base32Encode } from './totp.js';

/**
 * Admin recovery codes (backlog P10-03, ADR-0084). Ten codes per set, each 80 random bits shown as
 * `xxxx-xxxx-xxxx-xxxx` (lower-case base32). Only a SHA-256 of the normalised code (with a domain
 * prefix) is stored — the codes are high-entropy, so a fast hash is enough, like session tokens
 * (ADR-0017). Each code works once; regenerating replaces the whole set. Pure functions.
 */
export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_CODE_BYTES = 10;
const HASH_PREFIX = 'habit/admin-recovery-code/v1:';

/** A new set of recovery codes, formatted for display. */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () => {
    const raw = base32Encode(randomBytes(RECOVERY_CODE_BYTES)).toLowerCase();
    return raw.match(/.{4}/g)!.join('-');
  });
}

/**
 * The canonical form of a submitted code (upper-case base32, 16 characters; hyphens and spaces
 * ignored), or `null` when it cannot be a recovery code.
 */
export function normalizeRecoveryCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 64) return null;
  const clean = input.replace(/[\s-]/g, '').toUpperCase();
  return /^[A-Z2-7]{16}$/.test(clean) ? clean : null;
}

/** The stored hash of a code (32 bytes), or `null` when it is malformed. */
export function hashRecoveryCode(input: unknown): Uint8Array<ArrayBuffer> | null {
  const normalized = normalizeRecoveryCode(input);
  if (normalized === null) return null;
  return new Uint8Array(
    createHash('sha256')
      .update(HASH_PREFIX + normalized)
      .digest(),
  );
}
