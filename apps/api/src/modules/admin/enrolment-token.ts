import { createHash, randomBytes } from 'node:crypto';

/**
 * Admin enrolment tokens (backlog P10-02, ADR-0085): 256 random bits, base64url (43 characters),
 * printed once to the operator's terminal by the bootstrap CLI. Only a SHA-256 over a domain
 * prefix and the token is stored (a high-entropy secret needs no slow hash, ADR-0017). Pure
 * functions.
 */
const TOKEN_BYTES = 32;
const HASH_PREFIX = 'habit/admin-enrolment-token/v1:';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** Bounds of the token lifetime in minutes (SECURITY.md §2: at most 30; the database agrees). */
export const ENROLMENT_TOKEN_TTL_MIN_MINUTES = 5;
export const ENROLMENT_TOKEN_TTL_MAX_MINUTES = 30;
export const ENROLMENT_TOKEN_TTL_DEFAULT_MINUTES = 30;

/** A new random enrolment token. */
export function generateEnrolmentToken(): string {
  return randomBytes(TOKEN_BYTES).toString('base64url');
}

/** The stored hash of a token (32 bytes), or `null` when the input cannot be a token. */
export function hashEnrolmentToken(input: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof input !== 'string' || !TOKEN_PATTERN.test(input)) return null;
  return new Uint8Array(
    createHash('sha256')
      .update(HASH_PREFIX + input)
      .digest(),
  );
}
