import { z } from 'zod';

/**
 * Admin MFA settings (backlog P10-03, ADR-0084), read by the API only.
 *
 * `ADMIN_MFA_ENCRYPTION_KEY` encrypts the TOTP shared secrets of admin identities at rest
 * (AES-256-GCM): exactly 32 random bytes, base64 encoded — generate one with
 * `openssl rand -base64 32`; never commit it, keep it in the secret store, server-side only.
 * Unset: TOTP enrolment and TOTP verification are unavailable (503 `SERVICE_UNAVAILABLE`);
 * recovery codes still work. Losing or changing the key makes every enrolled TOTP factor unusable
 * (admins then sign in with a recovery code and enrol again) — see ADR-0084 for rotation.
 */

const REDACTED = '[redacted]';

/** The TOTP-secret encryption key, wrapped at once so it never serialises or prints. */
export class AdminMfaEncryptionKey {
  readonly #value: Buffer;

  constructor(value: Buffer) {
    if (value.length !== 32) throw new TypeError('The admin MFA key must be 32 bytes.');
    this.#value = Buffer.from(value);
  }

  /** The raw key. Call only where the cipher is created. */
  reveal(): Buffer {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `AdminMfaEncryptionKey(${REDACTED})`;
  }
}

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** A WebAuthn relying-party id: a lowercase registrable host name, no scheme, port or path. */
const RP_ID =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

const booleanFlag = z.preprocess(
  emptyToUndefined,
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
);

export const adminMfaEnvShape = {
  /**
   * Admin passkeys (WebAuthn, P10-03, ADR-0088): the relying-party id — the admin app's host name
   * or a registrable parent of it (e.g. `admin.example.com`). Every origin in `ADMIN_CORS_ORIGINS`
   * must be on this host or below it (checked at start-up); those origins are the only accepted
   * WebAuthn origins. Unset: passkey registration and verification answer 503
   * `SERVICE_UNAVAILABLE` (fail closed); TOTP and recovery codes still work. Changing it makes
   * every registered passkey unusable (they are bound to the RP id).
   */
  ADMIN_WEBAUTHN_RP_ID: z.preprocess(
    emptyToUndefined,
    z.string().regex(RP_ID, 'a lowercase host name such as admin.example.com').optional(),
  ),
  /** Name the authenticator shows for the admin relying party (not a secret). */
  ADMIN_WEBAUTHN_RP_NAME: z.preprocess(
    emptyToUndefined,
    z.string().trim().min(1).max(64).default('Habit Tracker Admin'),
  ),
  /**
   * Owner question (ROADMAP decision #78): when true, an Owner who has a passkey must use it for
   * sign-in MFA and step-up (TOTP refused with 403 `ADMIN_PASSKEY_REQUIRED`; recovery codes stay
   * the break-glass path) and cannot remove their last passkey. Default false (decision #74/#78).
   */
  ADMIN_OWNER_PASSKEY_REQUIRED: booleanFlag,
  ADMIN_MFA_ENCRYPTION_KEY: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .regex(BASE64, 'base64 of 32 random bytes (e.g. `openssl rand -base64 32`)')
      .refine(
        (v) => Buffer.from(v, 'base64').length === 32,
        'must decode to exactly 32 bytes (e.g. `openssl rand -base64 32`)',
      )
      .optional()
      .transform((v) =>
        v === undefined ? undefined : new AdminMfaEncryptionKey(Buffer.from(v, 'base64')),
      ),
  ),
};
