/**
 * Typed payment errors (ADR-0077 §4). Every failure of a payment call surfaces as a
 * {@link PaymentError} with a stable `code`. Messages are fixed per code and never contain a
 * provider payload, a card number, a header, a key or a customer detail, so a `PaymentError` is
 * safe to log and to serialise (`toJSON` keeps metadata only).
 *
 * A **declined** or **pending** payment is not an error: it is a normal {@link PaymentStatus} on
 * the result. Errors are for "the call itself could not be answered".
 */
export const PAYMENT_ERROR_CODES = [
  /** No provider is configured (`PAYMENTS_PROVIDER=none`), or the provider is down. */
  'PAYMENT_PROVIDER_UNAVAILABLE',
  /** The adapter does not declare the capability the call needs (ADR-0077 §3). */
  'CAPABILITY_NOT_SUPPORTED',
  /** The request is malformed (money, idempotency key, missing reference). Never retried. */
  'PAYMENT_INVALID_REQUEST',
  /** The idempotency key was already used with a different request. */
  'IDEMPOTENCY_KEY_REUSED',
  /** The provider knows no payment/session with that reference. */
  'PAYMENT_NOT_FOUND',
  /** A webhook failed signature verification (hook point; real verification is P9-07). */
  'WEBHOOK_SIGNATURE_INVALID',
  /** A webhook body could not be parsed into a known event. */
  'WEBHOOK_INVALID_PAYLOAD',
  /** A refund exceeds what is left to refund. */
  'REFUND_EXCEEDS_CAPTURED',
  /** Any other provider-side failure. */
  'PAYMENT_PROVIDER_ERROR',
] as const;

export type PaymentErrorCode = (typeof PAYMENT_ERROR_CODES)[number];

const MESSAGES: Readonly<Record<PaymentErrorCode, string>> = {
  PAYMENT_PROVIDER_UNAVAILABLE: 'Payments are not available.',
  CAPABILITY_NOT_SUPPORTED: 'The payment provider does not support this operation.',
  PAYMENT_INVALID_REQUEST: 'The payment request is invalid.',
  IDEMPOTENCY_KEY_REUSED: 'The idempotency key was already used for a different request.',
  PAYMENT_NOT_FOUND: 'The payment was not found at the provider.',
  WEBHOOK_SIGNATURE_INVALID: 'The payment webhook signature is invalid.',
  WEBHOOK_INVALID_PAYLOAD: 'The payment webhook payload is invalid.',
  REFUND_EXCEEDS_CAPTURED: 'The refund exceeds the refundable amount.',
  PAYMENT_PROVIDER_ERROR: 'The payment provider returned an error.',
};

const RETRYABLE_BY_DEFAULT: ReadonlySet<PaymentErrorCode> = new Set(['PAYMENT_PROVIDER_ERROR']);

/** Safe, structured details only: reasons, capability names, field paths. Never payloads. */
export type PaymentErrorDetails = Readonly<Record<string, string | number | boolean>>;

export interface PaymentErrorOptions {
  provider?: string;
  retryable?: boolean;
  details?: PaymentErrorDetails;
}

export class PaymentError extends Error {
  override readonly name = 'PaymentError';
  readonly code: PaymentErrorCode;
  readonly provider: string | undefined;
  readonly retryable: boolean;
  readonly details: PaymentErrorDetails | undefined;

  constructor(code: PaymentErrorCode, options: PaymentErrorOptions = {}) {
    super(MESSAGES[code]);
    this.code = code;
    this.provider = options.provider;
    this.retryable = options.retryable ?? RETRYABLE_BY_DEFAULT.has(code);
    this.details = options.details;
  }

  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      provider: this.provider,
      retryable: this.retryable,
      details: this.details,
    };
  }
}

export function isPaymentError(error: unknown, code?: PaymentErrorCode): error is PaymentError {
  return error instanceof PaymentError && (code === undefined || error.code === code);
}
