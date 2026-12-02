/**
 * Typed AI errors (ADR-0061 §3). Every failure of an AI call surfaces as an {@link AiError} with a
 * stable `code`. Messages are fixed per code and never contain prompt text, model output, request
 * bodies or keys, so an `AiError` is safe to log and to serialise (`toJSON` keeps metadata only).
 */
export const AI_ERROR_CODES = [
  'AI_TIMEOUT',
  'AI_RATE_LIMITED',
  'AI_UNAVAILABLE',
  'AI_INVALID_OUTPUT',
  'AI_PROVIDER_ERROR',
  'AI_CONTENT_BLOCKED',
  'AI_ABORTED',
] as const;

export type AiErrorCode = (typeof AI_ERROR_CODES)[number];

const MESSAGES: Readonly<Record<AiErrorCode, string>> = {
  AI_TIMEOUT: 'The AI provider did not answer in time.',
  AI_RATE_LIMITED: 'The AI provider is rate limiting requests.',
  AI_UNAVAILABLE: 'AI is not available.',
  AI_INVALID_OUTPUT: 'The AI provider returned output that does not match the expected shape.',
  AI_PROVIDER_ERROR: 'The AI provider returned an error.',
  AI_CONTENT_BLOCKED: 'The AI provider refused the request or blocked its output.',
  AI_ABORTED: 'The AI request was cancelled by the caller.',
};

/** Codes retried by default when an adapter does not say otherwise (transient by nature). */
const RETRYABLE_BY_DEFAULT: ReadonlySet<AiErrorCode> = new Set(['AI_TIMEOUT', 'AI_RATE_LIMITED']);

/**
 * Safe, structured details only: reasons, counts, issue paths, HTTP status codes. Never put a
 * prompt, a model answer, a header or a key in here.
 */
export type AiErrorDetails = Readonly<
  Record<string, string | number | boolean | readonly unknown[]>
>;

export interface AiErrorOptions {
  /** Provider id that failed (`fake`, `none`, …). */
  provider?: string;
  /** Whether the same request may succeed when tried again. Defaults per code. */
  retryable?: boolean;
  /** Provider hint for rate limits (milliseconds). */
  retryAfterMs?: number;
  details?: AiErrorDetails;
}

export class AiError extends Error {
  override readonly name = 'AiError';
  readonly code: AiErrorCode;
  readonly provider: string | undefined;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;
  readonly details: AiErrorDetails | undefined;

  constructor(code: AiErrorCode, options: AiErrorOptions = {}) {
    super(MESSAGES[code]);
    this.code = code;
    this.provider = options.provider;
    this.retryable = options.retryable ?? RETRYABLE_BY_DEFAULT.has(code);
    this.retryAfterMs = options.retryAfterMs;
    this.details = options.details;
  }

  /** Metadata only — the shape that may reach logs. */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      provider: this.provider,
      retryable: this.retryable,
      ...(this.retryAfterMs === undefined ? {} : { retryAfterMs: this.retryAfterMs }),
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}

export function isAiError(value: unknown): value is AiError {
  return value instanceof AiError;
}
