import type { CapabilityQuery, PaymentCapabilityProfile } from './capabilities.js';
import type { Money } from './money.js';

/**
 * The provider-agnostic payment contract (ADR-0077 §2). Business code depends on these types and
 * on {@link PaymentGateway} only — never on an adapter class (architecture rule + ADR-0077 §7).
 *
 * Rules every adapter follows (enforced by the conformance kit, `paymentAdapterConformance`):
 * - every mutating call carries an `idempotencyKey`; replaying it returns the first result, and
 *   reusing it for a different request is `IDEMPOTENCY_KEY_REUSED`;
 * - a payment is confirmed only by a **server-side** lookup or verify call — query parameters a
 *   browser brings back from a redirect are never trusted for the outcome;
 * - money is integer minor units ({@link Money});
 * - results and errors carry no card data (PAN, CVV, expiry) and no raw provider payload.
 */

/** Normalised payment status across providers. `declined` and `pending` are outcomes, not errors. */
export const PAYMENT_STATUSES = [
  'pending',
  'succeeded',
  'declined',
  'canceled',
  'refunded',
  'partially_refunded',
] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

/** What the money is for; drives the lifecycle mapping (P9-03, `lifecycleEventFor`). */
export const PAYMENT_PURPOSES = ['initial', 'renewal', 'recovery'] as const;
export type PaymentPurpose = (typeof PAYMENT_PURPOSES)[number];

/** Opaque, non-secret references we keep for a payment. */
export interface PaymentReference {
  /** Adapter id (`fake`, later the chosen gateways). */
  readonly provider: string;
  /** The provider's id for the payment/session (authority, token, intent id…). */
  readonly providerRef: string;
}

export interface CreateCheckoutInput {
  readonly idempotencyKey: string;
  readonly amount: Money;
  readonly purpose: PaymentPurpose;
  /** Our own subject reference (user + plan price); opaque to the provider, never PII. */
  readonly reference: string;
  /** Where the provider sends the browser back. The return itself proves nothing. */
  readonly returnUrl: string;
  /** Short, non-personal description shown on the provider page. */
  readonly description?: string;
}

export interface CheckoutSession extends PaymentReference {
  /** Hosted page to send the browser to. */
  readonly redirectUrl: string;
  readonly amount: Money;
  readonly status: PaymentStatus;
  /** ISO 8601; the provider stops accepting the session afterwards, when it says so. */
  readonly expiresAt: string | null;
}

export interface VerifyReturnInput {
  readonly idempotencyKey: string;
  readonly providerRef: string;
  /** The amount we expect — a mismatch is never treated as success. */
  readonly expectedAmount: Money;
  /**
   * The query string the browser came back with. Adapters may read **identifiers** from it
   * (e.g. a gateway authority) but must take the outcome from their own server-side call.
   */
  readonly returnParams?: Readonly<Record<string, string>>;
}

export interface PaymentResult extends PaymentReference {
  readonly status: PaymentStatus;
  readonly amount: Money;
  /** Amount refunded so far (same currency). */
  readonly refunded: Money;
  /** Provider decline/failure reason, normalised to a short code (`card_declined`, `expired`). */
  readonly failureCode: string | null;
  /** Bank/gateway trace id for support (not secret, never a card number). */
  readonly traceId: string | null;
}

export interface GetPaymentStatusInput {
  readonly providerRef: string;
  /**
   * The amount we recorded for this payment (P9-05, ADR-0077 amendment). Optional in the
   * contract; an adapter whose provider confirms a payment only by re-sending the amount
   * (Zarinpal's PaymentVerification) **requires** it and refuses the call without it
   * (`PAYMENT_INVALID_REQUEST`). Callers that hold a `payments` row (the reconciliation, the
   * return callback) always pass it. A mismatch is never treated as success.
   */
  readonly expectedAmount?: Money;
}

export interface RefundInput {
  readonly idempotencyKey: string;
  readonly providerRef: string;
  /** Omit for a full refund; set for a partial one (needs `refund_partial`). */
  readonly amount?: Money;
  readonly reason?: string;
}

export interface RefundResult extends PaymentReference {
  readonly refundRef: string;
  readonly status: 'pending' | 'succeeded' | 'failed';
  readonly amount: Money;
  /** The payment after the refund. */
  readonly payment: PaymentResult;
}

export interface CreateSubscriptionInput {
  readonly idempotencyKey: string;
  readonly amount: Money;
  readonly interval: 'month' | 'year';
  readonly reference: string;
  readonly returnUrl: string;
}

export interface ProviderSubscription extends PaymentReference {
  readonly status: 'pending' | 'active' | 'canceled';
  readonly redirectUrl: string | null;
}

export interface CancelSubscriptionInput {
  readonly idempotencyKey: string;
  readonly providerRef: string;
}

/** A webhook as received: raw body bytes (text) and lower-cased headers. */
export interface WebhookRequest {
  readonly rawBody: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export const PAYMENT_WEBHOOK_KINDS = [
  'payment.succeeded',
  'payment.declined',
  'payment.pending',
  'payment.canceled',
  'payment.refunded',
  'subscription.renewed',
  'subscription.renewal_failed',
  'subscription.canceled',
] as const;
export type PaymentWebhookKind = (typeof PAYMENT_WEBHOOK_KINDS)[number];

/** A verified, normalised webhook event. */
export interface PaymentWebhookEvent extends PaymentReference {
  /** Provider's event id — the dedupe key (`paymentEventKey`). */
  readonly eventId: string;
  readonly kind: PaymentWebhookKind;
  readonly purpose: PaymentPurpose;
  readonly amount: Money | null;
  readonly occurredAt: string;
}

/**
 * The outcome of a webhook signature check (P9-07, ADR-0078 §2). Reason codes only: never the
 * header, the secret or the body. `unsupported`: the adapter has no signed webhooks (`none`, a
 * redirect-only gateway such as Zarinpal).
 */
export type WebhookVerification =
  | { readonly ok: true; readonly timestamp: number }
  | {
      readonly ok: false;
      readonly reason:
        | 'unsupported'
        | 'missing_header'
        | 'malformed_header'
        | 'no_signature'
        | 'timestamp_out_of_tolerance'
        | 'signature_mismatch';
    };

/**
 * Signature verifier contract (P9-07). An adapter with `webhooks` verifies with the generic
 * HMAC helper (`verifyWebhookSignature`, Stripe-Signature format) or its provider's own scheme.
 * `parseWebhook` must call it **before** reading the body.
 */
export interface WebhookSignatureVerifier {
  verify(request: WebhookRequest): WebhookVerification;
}

/** The interface a provider adapter implements. Callers use {@link PaymentGateway} instead. */
export interface PaymentAdapter {
  /** Stable id (`none`, `fake`, later e.g. a gateway slug). */
  readonly id: string;
  /** False only for `none`. */
  readonly enabled: boolean;
  readonly capabilities: PaymentCapabilityProfile;

  createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession>;
  verifyReturn(input: VerifyReturnInput): Promise<PaymentResult>;
  getPaymentStatus(input: GetPaymentStatusInput): Promise<PaymentResult>;
  refund(input: RefundInput): Promise<RefundResult>;
  /** Only called when the profile has `recurring`. */
  createSubscription(input: CreateSubscriptionInput): Promise<ProviderSubscription>;
  /** Only called when the profile has `recurring`. */
  cancelSubscription(input: CancelSubscriptionInput): Promise<ProviderSubscription>;
  /**
   * Checks a webhook's signature (and its timestamp window) over the **raw** body and headers,
   * without reading the body. Adapters without `webhooks` answer `{ ok: false, reason:
   * 'unsupported' }`. Synchronous, no I/O.
   */
  verifyWebhook(request: WebhookRequest): WebhookVerification;
  /**
   * Only called when the profile has `webhooks`. Calls {@link verifyWebhook} first and fails with
   * `WEBHOOK_SIGNATURE_INVALID` (no detail) unless it passes; then parses the body.
   */
  parseWebhook(request: WebhookRequest): Promise<PaymentWebhookEvent>;
}

/**
 * The guarded surface business code uses: same methods as the adapter, plus capability checks,
 * money and idempotency-key validation, and metadata-only logging (`createPaymentGateway`).
 */
export interface PaymentGateway extends PaymentAdapter {
  supports(query: CapabilityQuery): boolean;
}

/**
 * Provider-neutral records (the issue's "Payment, PaymentEvent models"). Persistence is deferred
 * to the first real money flow (ADR-0077 §8): today nothing creates a payment in production
 * (`PAYMENTS_PROVIDER=none`), so these are the shapes a future `payments` / `payment_events`
 * table must hold — no card data, no raw payload.
 */
export interface PaymentRecord extends PaymentReference {
  readonly userId: string;
  readonly purpose: PaymentPurpose;
  readonly amount: Money;
  readonly refunded: Money;
  readonly status: PaymentStatus;
  readonly idempotencyKey: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PaymentEventRecord extends PaymentReference {
  /** Unique per provider event (`paymentEventKey`); equals the lifecycle `event_key` it causes. */
  readonly eventKey: string;
  readonly kind: PaymentWebhookKind | 'verify' | 'refund';
  readonly status: PaymentStatus;
  readonly occurredAt: string;
}
