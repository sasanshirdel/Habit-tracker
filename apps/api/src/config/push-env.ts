import { z } from 'zod';

/**
 * Web Push settings (backlog P8-05, ADR-0071), read by the API (public key, whether push is
 * available) and the worker (signing and sending). All three VAPID variables or none: without
 * them the push channel is unavailable and the UI says so. Generate a pair with
 * `pnpm --filter @habit/api push:vapid-keys`; never commit one.
 *
 * `PUSH_TEST_ENDPOINT_ORIGIN` adds one extra push-service origin (http allowed) to the allow-list
 * so the integration and browser suites can deliver to a local fake push service. It is refused
 * outside `NODE_ENV=test`.
 */

const REDACTED = '[redacted]';

/** The VAPID private key, wrapped at once so it never serialises or prints (like `AiSecret`). */
export class VapidPrivateKey {
  readonly #value: string;

  constructor(value: string) {
    if (value.length === 0) throw new TypeError('A VAPID private key cannot be empty.');
    this.#value = value;
  }

  /** The raw base64url scalar. Call only where the signing key is built. */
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
    return `VapidPrivateKey(${REDACTED})`;
  }
}

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const B64URL = /^[A-Za-z0-9_-]+$/;

export const pushEnvShape = {
  // 65-byte uncompressed P-256 point, base64url (87 characters). Public: sent to browsers.
  VAPID_PUBLIC_KEY: z.preprocess(
    emptyToUndefined,
    z.string().length(87, 'a base64url P-256 public key (87 characters)').regex(B64URL).optional(),
  ),
  // 32-byte P-256 scalar, base64url (43 characters). Server-side only; never NEXT_PUBLIC_*.
  VAPID_PRIVATE_KEY: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .length(43, 'a base64url P-256 private key (43 characters)')
      .regex(B64URL, 'a base64url P-256 private key (43 characters)')
      .optional()
      .transform((v) => (v === undefined ? undefined : new VapidPrivateKey(v))),
  ),
  // Contact for push services (RFC 8292 `sub`): `mailto:` address or `https:` URL.
  VAPID_SUBJECT: z.preprocess(
    emptyToUndefined,
    z
      .string()
      .max(254)
      .regex(/^(mailto:[^\s@<>"]+@[^\s@<>"]+|https:\/\/[^\s<>"]+)$/, 'a mailto: or https: URL')
      .optional(),
  ),
  // Tests only (NODE_ENV=test): one extra allowed push-service origin, e.g. http://127.0.0.1:4555.
  PUSH_TEST_ENDPOINT_ORIGIN: z.preprocess(
    emptyToUndefined,
    z
      .url({ protocol: /^https?$/ })
      .transform((v) => new URL(v).origin)
      .optional(),
  ),
};

export interface PushEnv {
  NODE_ENV: 'development' | 'test' | 'production';
  VAPID_PUBLIC_KEY?: string | undefined;
  VAPID_PRIVATE_KEY?: VapidPrivateKey | undefined;
  VAPID_SUBJECT?: string | undefined;
  PUSH_TEST_ENDPOINT_ORIGIN?: string | undefined;
}

/** Cross-field rules, reported by variable name only. Empty list = valid. */
export function pushEnvProblems(env: PushEnv): string[] {
  const problems: string[] = [];
  const set = [env.VAPID_PUBLIC_KEY, env.VAPID_PRIVATE_KEY, env.VAPID_SUBJECT].filter(
    (v) => v !== undefined,
  ).length;
  if (set !== 0 && set !== 3) {
    problems.push('VAPID_*: set VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and VAPID_SUBJECT together');
  }
  if (env.PUSH_TEST_ENDPOINT_ORIGIN !== undefined && env.NODE_ENV !== 'test') {
    problems.push('PUSH_TEST_ENDPOINT_ORIGIN: allowed only with NODE_ENV=test');
  }
  return problems;
}
