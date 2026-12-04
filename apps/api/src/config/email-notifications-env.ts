import { z } from 'zod';

/**
 * Email notifications (backlog P8-06, ADR-0072), read by the API (whether the email channel is
 * available; verifying unsubscribe links) and the worker (signing unsubscribe links in the emails
 * it sends). Unset = the email channel is unavailable and Settings says so. Both processes need the
 * same value. Generate one with `openssl rand -base64 48`; never commit it. Rotating it invalidates
 * every unsubscribe link already sent (the next email carries a new one).
 */

const REDACTED = '[redacted]';

/** The unsubscribe-link signing key, wrapped at once so it never serialises or prints. */
export class EmailNotificationsSecret {
  readonly #value: string;

  constructor(value: string) {
    if (value.length === 0) throw new TypeError('The email notifications secret cannot be empty.');
    this.#value = value;
  }

  /** The raw key. Call only where the HMAC key is used. */
  reveal(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return `EmailNotificationsSecret(${REDACTED})`;
  }
}

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);

export const emailNotificationsEnvShape = {
  // ≥ 32 characters of high-entropy text (e.g. 48 random bytes in base64). Server-side only.
  EMAIL_NOTIFICATIONS_SECRET: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .min(32, 'at least 32 characters (e.g. `openssl rand -base64 48`)')
      .max(512, 'at most 512 characters')
      .regex(/^\S+$/, 'no whitespace')
      .optional()
      .transform((v) => (v === undefined ? undefined : new EmailNotificationsSecret(v))),
  ),
};
