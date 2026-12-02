/**
 * A provider key held server-side (ADR-0061 §5). The value is kept in an ECMAScript private field,
 * so it is not an own enumerable property: `JSON.stringify`, `String()`, template literals,
 * `util.inspect` / `console.log` and structured logging all print `[redacted]`. The only way to
 * read it is {@link AiSecret.reveal}, which an adapter calls at the moment it builds the outgoing
 * request header — never earlier, and never into a log or error.
 */
const REDACTED = '[redacted]';

export class AiSecret {
  readonly #value: string;

  constructor(value: string) {
    if (value.length === 0) throw new TypeError('An AI secret cannot be empty.');
    this.#value = value;
  }

  /** The raw key. Call only where the request to the provider is built. */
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
    return `AiSecret(${REDACTED})`;
  }
}

/**
 * Where an adapter gets its key. Today the key comes from the validated environment
 * ({@link envSecretSource}); a secret manager (Vault, a cloud KMS, Docker/Kubernetes secrets) can
 * implement the same function later without touching any adapter. Asked per request so a rotated
 * key is picked up without a restart.
 */
export type AiSecretSource = () => Promise<AiSecret | undefined>;

export function envSecretSource(secret: AiSecret | undefined): AiSecretSource {
  return () => Promise.resolve(secret);
}
