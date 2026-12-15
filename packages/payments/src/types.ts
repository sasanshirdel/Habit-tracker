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
  /**
   * A short reason code (P9-10: {@link REFUND_REASONS}). Adapters forward only codes their
   * provider knows (Stripe: `duplicate`, `fraudulent`, `requested_by_customer`) and never free text.
   */
  readonly reason?: string;
}

/** P9-10 (ADR-0101): the reason codes a refund request may carry. */
export const REFUND_REASONS = [
  'requested_by_customer',
  'duplicate',
  'fraudulent',
  'other',
] as const;
export type RefundReason = (typeof REFUND_REASONS)[number];

/**
 * P9-10 (ADR-0101): a refund's state at the provider. `pending` covers Stripe's `pending` and
 * `requires_action`; `succeeded` money has left; `failed` / `canceled` no money moved (a
 * `succeeded` refund can still turn `failed` later at the bank).
 */
export const PROVIDER_REFUND_STATUSES = ['pending', 'succeeded', 'failed', 'canceled'] as const;
export type ProviderRefundStatus = (typeof PROVIDER_REFUND_STATUSES)[number];

export interface RefundResult extends PaymentReference {
  readonly refundRef: string;
  readonly status: 'pending' | 'succeeded' | 'failed';
  readonly amount: Money;
  /** The payment after the refund. */
  readonly payment: PaymentResult;
}

/**
 * P9-10 part 2 (ADR-0103): look up one refund at the provider (needs `refund_full`). Used by the
 * stuck-refund sweep, never to create anything. With `refundRef` the refund is read by its id;
 * without it (the create call never answered) the payment's refunds are listed and matched by
 * our idempotency key echoed back in provider metadata.
 */
export interface RetrieveRefundInput {
  /** The payment the refund belongs to, as we stored it (Stripe: session, invoice or intent). */
  readonly providerRef: string;
  /** The provider's refund id, when the create call returned one. */
  readonly refundRef?: string | null;
  /** Our refund idempotency key (the one sent with the create call). */
  readonly idempotencyKey: string;
}

/** P9-10 part 2: a refund as the provider reports it now. */
export interface ProviderRefund {
  readonly refundRef: string;
  readonly status: ProviderRefundStatus;
  readonly amount: Money;
  /** Our idempotency key from provider metadata; null for a refund made elsewhere. */
  readonly refundKey: string | null;
}

/**
 * P9-10 part 2: the answer of {@link PaymentAdapter.retrieveRefund}.
 * - `found`: the refund, and the provider payment it names (Stripe: the payment intent — the same
 *   reference its refund webhooks carry).
 * - not found: `exhaustive` is true only when every refund of the payment was read and none
 *   carries our key (a lookup by id that answers 404, or a list cut short, is not exhaustive);
 *   `unkeyed` lists the payment's refunds that carry no key of ours (made elsewhere), so the
 *   caller can tell whether one of them could be ours.
 */
export type RefundLookup =
  | {
      readonly found: true;
      readonly provider: string;
      readonly paymentRef: string;
      readonly refund: ProviderRefund;
    }
  | {
      readonly found: false;
      readonly provider: string;
      readonly exhaustive: boolean;
      readonly unkeyed: readonly ProviderRefund[];
    };

export interface CreateSubscriptionInput {
  readonly idempotencyKey: string;
  readonly amount: Money;
  readonly interval: 'month' | 'year';
  readonly reference: string;
  readonly returnUrl: string;
}

export interface ProviderSubscription extends PaymentReference {
  /**
   * `pending`: not paid yet (a checkout is open); `active`: renewing; `canceled`: will not renew
   * (canceled at period end, or already ended — see {@link endedAt}).
   */
  readonly status: 'pending' | 'active' | 'canceled';
  readonly redirectUrl: string | null;
  /**
   * P9-06 (ADR-0077 amendment), optional: the provider's paid-through date (ISO 8601) when it
   * reports one (Stripe: the subscription item's `current_period_end`).
   */
  readonly currentPeriodEnd?: string | null;
  /** P9-06, optional: when the provider subscription ended for good (ISO 8601), if it has. */
  readonly endedAt?: string | null;
}

/** P9-06 (ADR-0077 amendment): look up a provider subscription (needs `recurring`). */
export interface GetSubscriptionInput {
  readonly providerRef: string;
}

/** P9-06 (ADR-0077 amendment): a provider-hosted billing portal session (`customer_portal`). */
export interface CreatePortalSessionInput {
  readonly idempotencyKey: string;
  /** The provider's customer reference (Stripe `cus_…`), from our subscription mapping. */
  readonly customerRef: string;
  /** Where the portal sends the browser back. */
  readonly returnUrl: string;
}

export interface PortalSession {
  readonly provider: string;
  /** Short-lived hosted page; never logged or stored. */
  readonly url: string;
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
  // P9-06 (ADR-0077 amendment, Stripe): a scheduled cancel undone, a subscription that ended for
  // good, and a verified event we deliberately do not act on (stored as `ignored`).
  'subscription.resumed',
  'subscription.ended',
  'event.ignored',
  // P9-10 (ADR-0101): a refund was created or changed state at the provider (Stripe
  // `refund.created` / `refund.updated` / `refund.failed`); carries {@link RefundEventContext}.
  'refund.updated',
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
  /**
   * P9-06 (ADR-0077 amendment) — optional context a subscription provider (Stripe) sends, so an
   * event that does not name the payment we created can still be tied to it:
   * - `subscriptionRef` / `customerRef`: the provider subscription / customer (`sub_…`,
   *   `cus_…`); renewals and subscription-level events are resolved through our mapping;
   * - `paymentKey`: our own idempotency key echoed back from provider metadata (resolves the
   *   initial payment even before the checkout-completed event has been processed);
   * - `relatedRefs`: other provider ids of the same payment (invoice, payment intent) that later
   *   events may use instead of `providerRef`;
   * - `periodEnd`: the paid-through date the event reports (ISO 8601).
   */
  readonly subscriptionRef?: string | null;
  readonly customerRef?: string | null;
  readonly paymentKey?: string | null;
  readonly relatedRefs?: readonly string[];
  readonly periodEnd?: string | null;
  /** P9-06: why an `event.ignored` was ignored (a short code, e.g. `unhandled_type`). */
  readonly ignoredReason?: string;
  /**
   * P9-10 (ADR-0101), only on `refund.updated`: the refund itself. `amount` (on the event) is the
   * refund's amount; `providerRef` names the payment (Stripe: the payment intent).
   */
  readonly refund?: RefundEventContext;
}

/** P9-10 (ADR-0101): the refund a `refund.updated` event is about. */
export interface RefundEventContext {
  /** The provider's refund id (Stripe `re_…`). */
  readonly refundRef: string;
  readonly status: ProviderRefundStatus;
  /** Our refund idempotency key echoed back from provider metadata (null: made elsewhere). */
  readonly refundKey: string | null;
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
  /** P9-10 part 2 (ADR-0103): only called when the profile has `refund_full`. Read-only. */
  retrieveRefund(input: RetrieveRefundInput): Promise<RefundLookup>;
  /** Only called when the profile has `recurring`. */
  createSubscription(input: CreateSubscriptionInput): Promise<ProviderSubscription>;
  /** Only called when the profile has `recurring`. */
  cancelSubscription(input: CancelSubscriptionInput): Promise<ProviderSubscription>;
  /** P9-06: only called when the profile has `recurring`. */
  getSubscription(input: GetSubscriptionInput): Promise<ProviderSubscription>;
  /** P9-06: only called when the profile has `customer_portal`. */
  createPortalSession(input: CreatePortalSessionInput): Promise<PortalSession>;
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
