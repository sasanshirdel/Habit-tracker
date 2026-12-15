import { defineCapabilities, type PaymentCapabilityProfile } from '../capabilities.js';
import {
  isPaymentError,
  PaymentError,
  type PaymentErrorCode,
  type PaymentErrorDetails,
} from '../errors.js';
import { equalMoney, money, type Money } from '../money.js';
import type {
  CancelSubscriptionInput,
  CheckoutSession,
  CreateCheckoutInput,
  CreatePortalSessionInput,
  CreateSubscriptionInput,
  GetPaymentStatusInput,
  GetSubscriptionInput,
  PaymentAdapter,
  PaymentPurpose,
  PaymentResult,
  PaymentStatus,
  PaymentWebhookEvent,
  PaymentWebhookKind,
  PortalSession,
  ProviderRefund,
  ProviderRefundStatus,
  ProviderSubscription,
  RefundInput,
  RefundLookup,
  RefundResult,
  RetrieveRefundInput,
  VerifyReturnInput,
  WebhookRequest,
  WebhookVerification,
} from '../types.js';
import { DEFAULT_WEBHOOK_TOLERANCE_SECONDS, verifyWebhookSignature } from '../webhook-signature.js';

/**
 * `stripe` — the international provider chosen by the owner on 2026-12-05 (backlog P9-06,
 * ADR-0080). The Stripe REST API (`https://api.stripe.com/v1`) over Node's built-in `fetch`:
 * **no SDK, no dependency**. Form-encoded requests, `Authorization: Bearer <secret key>`, a
 * pinned `Stripe-Version` ({@link STRIPE_API_VERSION}), an `Idempotency-Key` on every POST, and a
 * hard timeout on every call.
 *
 * - One-time: a Checkout Session in `payment` mode with inline USD `price_data` (our catalogue
 *   amount, exactly). Recurring: a Checkout Session in `subscription` mode with the configured
 *   USD Price id for the interval — the Price is fetched first and must match our amount,
 *   currency and interval, or the call is refused (`price_mismatch`).
 * - Our idempotency key travels as `metadata.habit_key` on the session, its payment intent and
 *   the subscription, so any later event can be tied back to the payment we created.
 * - Outcomes come only from Stripe: a server-side retrieve (`verifyReturn`, `getPaymentStatus`)
 *   or a signature-checked webhook (`parseWebhook`). The `session_id` the browser brings back
 *   only identifies the session.
 * - Webhooks: the `Stripe-Signature` header (`t=…,v1=…`, HMAC-SHA256 of `"t.body"`, 300 s
 *   tolerance, several v1 values and several of our secrets during a rotation) is verified with
 *   the generic helper before the body is read. Handled types and their mapping are in
 *   {@link parseStripeEvent}; every other type is `event.ignored`.
 *
 * Secrets: the secret key lives in a private field, is sent only in the `Authorization` header
 * to {@link STRIPE_API_BASE} and never appears in a result, an error or a log. Errors carry
 * Stripe's `type` / `code` / `decline_code` (short enums) only — never its `message`.
 *
 * Refunds (P9-10, ADR-0101): full and partial, `POST /v1/refunds` on the payment intent behind
 * our checkout session or invoice, with our idempotency key as Stripe's `Idempotency-Key` and as
 * `metadata.habit_refund_key`, and a reason code from Stripe's enum only (never free text). The
 * synchronous answer is not the final state: `refund.created` / `refund.updated` /
 * `refund.failed` (and the full `charge.refunded`) are.
 */
export type StripeMode = 'test' | 'live';

export const STRIPE_API_BASE = 'https://api.stripe.com';
/** Pinned API version (ADR-0080 §2). Webhook endpoints must be created with the same version. */
export const STRIPE_API_VERSION = '2026-11-18.endive';
/** Lower-case header Stripe signs webhooks into. */
export const STRIPE_SIGNATURE_HEADER = 'stripe-signature';
export const STRIPE_DEFAULT_TIMEOUT_MS = 10_000;
export const STRIPE_DEFAULT_DESCRIPTION = 'Habit Tracker';

/** `sk_test_…` / `rk_test_…` (restricted keys recommended) or their `_live_` forms. */
export const STRIPE_SECRET_KEY_PATTERN = /^(?:sk|rk)_(test|live)_[A-Za-z0-9]{16,247}$/;
/** `whsec_…` endpoint signing secret. */
export const STRIPE_WEBHOOK_SECRET_PATTERN = /^whsec_[A-Za-z0-9+/=_-]{16,250}$/;
export const STRIPE_PRICE_ID_PATTERN = /^price_[A-Za-z0-9]{6,250}$/;
export const STRIPE_SESSION_ID_PATTERN = /^cs_(?:test|live)_[A-Za-z0-9]{1,250}$/;
const SUBSCRIPTION_ID = /^sub_[A-Za-z0-9]{1,250}$/;
const INVOICE_ID = /^in_[A-Za-z0-9]{1,250}$/;
const CUSTOMER_ID = /^cus_[A-Za-z0-9]{1,250}$/;
/** Any Stripe object id we read from a payload (prefix + opaque alphanumerics). */
const OBJECT_ID = /^[a-z]{2,8}_(?:test_|live_)?[A-Za-z0-9]{1,250}$/;
const EVENT_ID = /^evt_[A-Za-z0-9_]{1,250}$/;
const REFUND_ID = /^(?:re|pyr)_[A-Za-z0-9]{1,250}$/;
const PAYMENT_INTENT_ID = /^pi_[A-Za-z0-9]{1,250}$/;
/** Stripe's refund `reason` enum; anything else is not sent. */
const STRIPE_REFUND_REASONS: ReadonlySet<string> = new Set([
  'duplicate',
  'fraudulent',
  'requested_by_customer',
]);
/** Stripe enums (`card_declined`, `insufficient_funds`…) we may copy into errors and results. */
const STRIPE_CODE = /^[a-z0-9_]{1,64}$/;
const HABIT_KEY = /^[A-Za-z0-9._:-]{8,128}$/;
/** P9-10 part 2: pages of 100 refunds read per payment intent before a lookup gives up. */
const REFUND_LIST_MAX_PAGES = 5;

/**
 * One-time and recurring charges in USD, confirmed by a server-side retrieve or a signed webhook;
 * Stripe honours idempotency keys; a hosted customer portal; full and partial refunds (P9-10,
 * ADR-0101). No trials or proration (not used). Regions: none declared — eligibility is the merchant's (ADR-0080 §6).
 */
export const STRIPE_CAPABILITIES: PaymentCapabilityProfile = defineCapabilities({
  features: [
    'one_time',
    'recurring',
    'webhooks',
    'redirect_verify',
    'native_idempotency',
    'customer_portal',
    'refund_partial',
  ],
  currencies: ['USD'],
  regions: [],
});

export interface StripePrices {
  readonly month?: string;
  readonly year?: string;
}

export interface StripeAdapterOptions {
  readonly secretKey: string;
  readonly mode: StripeMode;
  /** Endpoint signing secret(s) (`whsec_…`); several while rotating — all verify. */
  readonly webhookSecrets: readonly string[];
  /** Price id per billing interval (the paid plan's USD prices). */
  readonly prices?: StripePrices;
  readonly timeoutMs?: number;
  readonly webhookToleranceSeconds?: number;
  /** HTTP layer; defaults to the global `fetch`, looked up at call time (tests stub it). */
  readonly fetch?: typeof fetch;
  /** Clock (ms since epoch) for the signature window. */
  readonly now?: () => number;
}

type Json = Record<string, unknown>;
type FormValue = string | number | boolean | null | undefined | FormObject | readonly FormValue[];
interface FormObject {
  readonly [key: string]: FormValue;
}

export class StripePaymentAdapter implements PaymentAdapter {
  readonly id = 'stripe';
  readonly enabled = true;
  readonly capabilities = STRIPE_CAPABILITIES;
  readonly mode: StripeMode;

  readonly #secretKey: string;
  readonly #webhookSecrets: readonly string[];
  readonly #prices: StripePrices;
  readonly #timeoutMs: number;
  readonly #tolerance: number;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;

  constructor(options: StripeAdapterOptions) {
    const keyMode = STRIPE_SECRET_KEY_PATTERN.exec(options.secretKey)?.[1];
    if (keyMode === undefined) {
      // Names the setting, never the value.
      throw new Error('PAYMENTS_STRIPE_SECRET_KEY must be a Stripe secret or restricted key.');
    }
    if (keyMode !== options.mode) {
      throw new Error('PAYMENTS_STRIPE_SECRET_KEY does not match PAYMENTS_STRIPE_MODE.');
    }
    if (
      options.webhookSecrets.length === 0 ||
      !options.webhookSecrets.every((s) => STRIPE_WEBHOOK_SECRET_PATTERN.test(s))
    ) {
      throw new Error('PAYMENTS_STRIPE_WEBHOOK_SECRET must list whsec_ signing secrets.');
    }
    for (const price of Object.values(options.prices ?? {})) {
      if (price !== undefined && !STRIPE_PRICE_ID_PATTERN.test(price)) {
        throw new Error('PAYMENTS_STRIPE_PRICE_* must be Stripe price ids.');
      }
    }
    this.mode = options.mode;
    this.#secretKey = options.secretKey;
    this.#webhookSecrets = [...options.webhookSecrets];
    this.#prices = { ...options.prices };
    this.#timeoutMs = options.timeoutMs ?? STRIPE_DEFAULT_TIMEOUT_MS;
    this.#tolerance = options.webhookToleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#now = options.now ?? (() => Date.now());
  }

  /** Never serialise a secret (they live in private fields; this keeps logs tidy too). */
  toJSON(): Record<string, unknown> {
    return { id: this.id, mode: this.mode, apiVersion: STRIPE_API_VERSION };
  }

  // ---------------------------------------------------------------------------------------------
  // Checkout and subscriptions

  async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
    this.requireUsd(input.amount);
    const reference = this.reference(input.reference);
    const urls = this.returnUrls(input.returnUrl);
    const session = await this.post(
      '/v1/checkout/sessions',
      {
        mode: 'payment',
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: 'usd',
              unit_amount: input.amount.amountMinor,
              product_data: { name: description(input.description) },
            },
          },
        ],
        ...urls,
        client_reference_id: reference,
        metadata: { habit_key: input.idempotencyKey, habit_purpose: input.purpose },
        payment_intent_data: { metadata: { habit_key: input.idempotencyKey } },
      },
      `habit-checkout:${input.idempotencyKey}`,
    );
    return this.checkoutFrom(session, input.amount);
  }

  async createSubscription(input: CreateSubscriptionInput): Promise<ProviderSubscription> {
    this.requireUsd(input.amount);
    const reference = this.reference(input.reference);
    const priceId = this.#prices[input.interval];
    if (priceId === undefined) {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { reason: 'price_not_configured', interval: input.interval },
      });
    }
    const urls = this.returnUrls(input.returnUrl);
    // The Price must be exactly what our catalogue sells, or we refuse before any checkout.
    const price = await this.get(`/v1/prices/${priceId}`);
    const recurring = asObject(price.recurring);
    if (
      price.active !== true ||
      price.currency !== 'usd' ||
      price.unit_amount !== input.amount.amountMinor ||
      recurring?.interval !== input.interval ||
      (recurring.interval_count ?? 1) !== 1
    ) {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { reason: 'price_mismatch', interval: input.interval },
      });
    }
    const session = await this.post(
      '/v1/checkout/sessions',
      {
        mode: 'subscription',
        line_items: [{ price: priceId, quantity: 1 }],
        ...urls,
        client_reference_id: reference,
        metadata: { habit_key: input.idempotencyKey, habit_purpose: 'initial' },
        subscription_data: { metadata: { habit_key: input.idempotencyKey } },
      },
      `habit-subscribe:${input.idempotencyKey}`,
    );
    const checkout = this.checkoutFrom(session, input.amount);
    return {
      provider: this.id,
      providerRef: checkout.providerRef,
      status: 'pending',
      redirectUrl: checkout.redirectUrl,
    };
  }

  /**
   * Cancels at **period end** (`cancel_at_period_end=true`; the plan stays until then, matching
   * the lifecycle's `cancel`). Given a checkout session id: cancels the subscription it created,
   * or expires the session if it was never completed.
   */
  async cancelSubscription(input: CancelSubscriptionInput): Promise<ProviderSubscription> {
    let subscriptionId = input.providerRef;
    if (STRIPE_SESSION_ID_PATTERN.test(input.providerRef)) {
      const session = await this.get(`/v1/checkout/sessions/${input.providerRef}`);
      const sub = idOf(session.subscription);
      if (sub === null) {
        if (session.status === 'open') {
          await this.post(
            `/v1/checkout/sessions/${input.providerRef}/expire`,
            {},
            `habit-expire:${input.idempotencyKey}`,
          );
        }
        return {
          provider: this.id,
          providerRef: input.providerRef,
          status: 'canceled',
          redirectUrl: null,
        };
      }
      subscriptionId = sub;
    }
    if (!SUBSCRIPTION_ID.test(subscriptionId)) {
      throw new PaymentError('PAYMENT_NOT_FOUND', { provider: this.id });
    }
    const current = await this.get(`/v1/subscriptions/${subscriptionId}`);
    if (subscriptionMapped(current).status === 'canceled') {
      return { ...this.subscriptionFrom(current), providerRef: input.providerRef };
    }
    const updated = await this.post(
      `/v1/subscriptions/${subscriptionId}`,
      { cancel_at_period_end: true },
      `habit-cancel:${input.idempotencyKey}`,
    );
    return { ...this.subscriptionFrom(updated), providerRef: input.providerRef };
  }

  async getSubscription(input: GetSubscriptionInput): Promise<ProviderSubscription> {
    if (STRIPE_SESSION_ID_PATTERN.test(input.providerRef)) {
      const session = await this.get(`/v1/checkout/sessions/${input.providerRef}`);
      const sub = idOf(session.subscription);
      if (sub === null) {
        return {
          provider: this.id,
          providerRef: input.providerRef,
          status: session.status === 'open' ? 'pending' : 'canceled',
          redirectUrl: session.status === 'open' ? httpsUrl(session.url) : null,
        };
      }
      return this.subscriptionFrom(await this.get(`/v1/subscriptions/${sub}`));
    }
    if (!SUBSCRIPTION_ID.test(input.providerRef)) {
      throw new PaymentError('PAYMENT_NOT_FOUND', { provider: this.id });
    }
    return this.subscriptionFrom(await this.get(`/v1/subscriptions/${input.providerRef}`));
  }

  async createPortalSession(input: CreatePortalSessionInput): Promise<PortalSession> {
    if (!CUSTOMER_ID.test(input.customerRef)) {
      throw new PaymentError('PAYMENT_NOT_FOUND', { provider: this.id });
    }
    const returnUrl = this.checkedUrl(input.returnUrl);
    const session = await this.post(
      '/v1/billing_portal/sessions',
      { customer: input.customerRef, return_url: returnUrl },
      `habit-portal:${input.idempotencyKey}`,
    );
    const url = httpsUrl(session.url);
    if (url === null) throw this.malformed();
    return { provider: this.id, url };
  }

  // ---------------------------------------------------------------------------------------------
  // Status

  async verifyReturn(input: VerifyReturnInput): Promise<PaymentResult> {
    // `input.returnParams` (session_id) is deliberately not read: the session arrives as
    // `providerRef`, and the outcome comes from Stripe's own answer only.
    return this.status(input.providerRef, input.expectedAmount);
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<PaymentResult> {
    return this.status(input.providerRef, input.expectedAmount);
  }

  /**
   * P9-10 (ADR-0101): refunds the payment intent behind `providerRef` (a checkout session or an
   * invoice). `amount` omitted = everything not yet refunded. The answer carries the refund's
   * state at creation and the charge after it; the final state arrives by webhook.
   */
  async refund(input: RefundInput): Promise<RefundResult> {
    if (input.amount !== undefined) this.requireUsd(input.amount);
    const intent = await this.paymentIntentOf(input.providerRef);
    const reason =
      input.reason !== undefined && STRIPE_REFUND_REASONS.has(input.reason) ? input.reason : null;
    const refund = await this.post(
      '/v1/refunds',
      {
        payment_intent: intent,
        amount: input.amount?.amountMinor,
        reason,
        metadata: { habit_refund_key: input.idempotencyKey },
        expand: ['charge'],
      },
      `habit-refund:${input.idempotencyKey}`,
    );
    const refundRef = typeof refund.id === 'string' && REFUND_ID.test(refund.id) ? refund.id : null;
    const status = refundStatus(refund.status);
    const charge = asObject(refund.charge);
    if (
      refundRef === null ||
      status === null ||
      refund.currency !== 'usd' ||
      !isMinor(refund.amount) ||
      charge === null ||
      charge.currency !== 'usd' ||
      !isMinor(charge.amount) ||
      !isMinor(charge.amount_refunded)
    ) {
      throw this.malformed();
    }
    const amount = money(charge.amount, 'USD');
    const refunded = money(charge.amount_refunded, 'USD');
    return {
      provider: this.id,
      providerRef: input.providerRef,
      refundRef,
      status: status === 'canceled' ? 'failed' : status,
      amount: money(refund.amount, 'USD'),
      payment: {
        provider: this.id,
        providerRef: input.providerRef,
        status:
          charge.refunded === true
            ? 'refunded'
            : refunded.amountMinor > 0
              ? 'partially_refunded'
              : 'succeeded',
        amount,
        refunded,
        failureCode: null,
        traceId: intent,
      },
    };
  }

  /**
   * P9-10 part 2 (ADR-0103): read-only lookup for the stuck-refund sweep. With `refundRef`:
   * `GET /v1/refunds/:id` (a 404 is "not found", never exhaustive). Without it (our create call
   * never answered): `GET /v1/refunds?payment_intent=…` on the intent behind `providerRef`, every
   * page up to {@link REFUND_LIST_MAX_PAGES}, matched by `metadata.habit_refund_key`. Never sends
   * a refund.
   */
  async retrieveRefund(input: RetrieveRefundInput): Promise<RefundLookup> {
    if (input.refundRef !== undefined && input.refundRef !== null) {
      if (!REFUND_ID.test(input.refundRef)) {
        throw new PaymentError('PAYMENT_INVALID_REQUEST', {
          provider: this.id,
          details: { field: 'refundRef' },
        });
      }
      let raw: Json;
      try {
        raw = await this.get(`/v1/refunds/${input.refundRef}`);
      } catch (error) {
        if (isPaymentError(error) && error.code === 'PAYMENT_NOT_FOUND') {
          return { found: false, provider: this.id, exhaustive: false, unkeyed: [] };
        }
        throw error;
      }
      const refund = this.providerRefund(raw);
      const intent = matching(idOf(raw.payment_intent), PAYMENT_INTENT_ID);
      if (intent === null || refund.refundRef !== input.refundRef) throw this.malformed();
      return { found: true, provider: this.id, paymentRef: intent, refund };
    }
    const intent = await this.paymentIntentOf(input.providerRef);
    const unkeyed: ProviderRefund[] = [];
    let startingAfter: string | null = null;
    for (let page = 0; page < REFUND_LIST_MAX_PAGES; page += 1) {
      const list = await this.get('/v1/refunds', {
        payment_intent: intent,
        limit: '100',
        ...(startingAfter === null ? {} : { starting_after: startingAfter }),
      });
      if (!Array.isArray(list.data)) throw this.malformed();
      for (const item of list.data) {
        const raw = asObject(item);
        if (raw === null) throw this.malformed();
        const refund = this.providerRefund(raw);
        if (refund.refundKey === input.idempotencyKey) {
          return { found: true, provider: this.id, paymentRef: intent, refund };
        }
        if (refund.refundKey === null) unkeyed.push(refund);
        startingAfter = refund.refundRef;
      }
      if (list.has_more !== true) {
        return { found: false, provider: this.id, exhaustive: true, unkeyed };
      }
      if (list.data.length === 0) break; // "more" but an empty page: not a complete answer.
    }
    // More refunds on one payment than we read: we cannot say ours is not among them.
    return { found: false, provider: this.id, exhaustive: false, unkeyed };
  }

  /** A Stripe refund object → {@link ProviderRefund} (USD only; anything unreadable throws). */
  private providerRefund(raw: Json): ProviderRefund {
    const refundRef = typeof raw.id === 'string' && REFUND_ID.test(raw.id) ? raw.id : null;
    const status = refundStatus(raw.status);
    if (refundRef === null || status === null || raw.currency !== 'usd' || !isMinor(raw.amount)) {
      throw this.malformed();
    }
    const key = asObject(raw.metadata)?.habit_refund_key;
    return {
      refundRef,
      status,
      amount: money(raw.amount, 'USD'),
      refundKey: typeof key === 'string' && HABIT_KEY.test(key) ? key : null,
    };
  }

  /** The payment intent that took the money of a checkout session or an invoice (P9-10). */
  private async paymentIntentOf(ref: string): Promise<string> {
    let invoice: string | null = null;
    if (STRIPE_SESSION_ID_PATTERN.test(ref)) {
      const session = await this.get(`/v1/checkout/sessions/${ref}`);
      const intent = idOf(session.payment_intent);
      if (intent !== null && PAYMENT_INTENT_ID.test(intent)) return intent;
      invoice = matching(idOf(session.invoice), INVOICE_ID);
    } else if (INVOICE_ID.test(ref)) {
      invoice = ref;
    } else if (PAYMENT_INTENT_ID.test(ref)) {
      return ref;
    }
    if (invoice === null) {
      // Nothing was paid on this session (or the reference is not one of ours).
      throw new PaymentError('PAYMENT_NOT_FOUND', { provider: this.id });
    }
    const list = await this.get('/v1/invoice_payments', {
      invoice,
      status: 'paid',
      limit: '10',
    });
    for (const raw of Array.isArray(list.data) ? list.data : []) {
      const payment = asObject(asObject(raw)?.payment);
      const intent = payment?.type === 'payment_intent' ? idOf(payment.payment_intent) : null;
      if (intent !== null && PAYMENT_INTENT_ID.test(intent)) return intent;
    }
    throw new PaymentError('PAYMENT_NOT_FOUND', { provider: this.id });
  }

  private async status(ref: string, expected: Money | undefined): Promise<PaymentResult> {
    if (STRIPE_SESSION_ID_PATTERN.test(ref)) {
      const session = await this.get(`/v1/checkout/sessions/${ref}`, {
        'expand[]': 'payment_intent',
      });
      if (session.currency !== 'usd' || !isMinor(session.amount_total)) throw this.malformed();
      const amount = money(session.amount_total, 'USD');
      this.checkAmount(amount, expected);
      const intent = asObject(session.payment_intent);
      const lastError = asObject(intent?.last_payment_error);
      const declineCode = code(lastError?.decline_code) ?? code(lastError?.code);
      let status: PaymentStatus = 'pending';
      let failure: string | null = null;
      if (session.status === 'complete') {
        status =
          session.payment_status === 'paid' || session.payment_status === 'no_payment_required'
            ? 'succeeded'
            : 'pending';
      } else if (lastError !== null && intent?.status === 'requires_payment_method') {
        status = 'declined';
        failure = declineCode ?? 'card_declined';
      } else if (session.status === 'expired') {
        status = 'canceled';
        failure = 'expired';
      }
      return this.result(ref, amount, status, failure, idOf(session.payment_intent));
    }
    if (INVOICE_ID.test(ref)) {
      const invoice = await this.get(`/v1/invoices/${ref}`);
      const paid = invoice.status === 'paid';
      const minor = paid ? invoice.amount_paid : invoice.amount_due;
      if (invoice.currency !== 'usd' || !isMinor(minor)) throw this.malformed();
      const amount = money(minor, 'USD');
      this.checkAmount(amount, expected);
      let status: PaymentStatus = 'pending';
      let failure: string | null = null;
      if (paid) status = 'succeeded';
      else if (invoice.status === 'void') {
        status = 'canceled';
        failure = 'void';
      } else if (invoice.status === 'uncollectible') {
        status = 'declined';
        failure = 'uncollectible';
      } else if (invoice.status === 'open' && isMinor(invoice.attempt_count)) {
        if (invoice.attempt_count > 0) {
          status = 'declined';
          failure = 'payment_failed';
        }
      }
      return this.result(ref, amount, status, failure, null);
    }
    throw new PaymentError('PAYMENT_NOT_FOUND', { provider: this.id });
  }

  // ---------------------------------------------------------------------------------------------
  // Webhooks

  verifyWebhook(request: WebhookRequest): WebhookVerification {
    return verifyWebhookSignature({
      secrets: this.#webhookSecrets,
      payload: request.rawBody,
      header: request.headers[STRIPE_SIGNATURE_HEADER],
      toleranceSeconds: this.#tolerance,
      now: this.#now,
    });
  }

  async parseWebhook(request: WebhookRequest): Promise<PaymentWebhookEvent> {
    if (!this.verifyWebhook(request).ok) {
      throw new PaymentError('WEBHOOK_SIGNATURE_INVALID', { provider: this.id });
    }
    let body: unknown;
    try {
      body = JSON.parse(request.rawBody);
    } catch {
      throw new PaymentError('WEBHOOK_INVALID_PAYLOAD', { provider: this.id });
    }
    const event = parseStripeEvent(body, this.mode);
    if (event === null) throw new PaymentError('WEBHOOK_INVALID_PAYLOAD', { provider: this.id });
    if (event.lookupInvoiceFor === undefined) return event.event;
    // A full refund names the payment intent only; an invoice payment's intent is linked to its
    // invoice by Stripe's invoice-payments list (one read). An outage here is retryable by Stripe.
    const list = await this.get('/v1/invoice_payments', {
      'payment[type]': 'payment_intent',
      'payment[payment_intent]': event.lookupInvoiceFor,
      limit: '1',
    });
    const first = Array.isArray(list.data) ? asObject(list.data[0]) : null;
    const invoice = idOf(first?.invoice);
    return invoice !== null && INVOICE_ID.test(invoice)
      ? { ...event.event, relatedRefs: [...(event.event.relatedRefs ?? []), invoice] }
      : event.event;
  }

  // ---------------------------------------------------------------------------------------------
  // HTTP

  private get(path: string, query: Readonly<Record<string, string>> = {}): Promise<Json> {
    const search = new URLSearchParams(query).toString();
    return this.send('GET', `${path}${search ? `?${search}` : ''}`, undefined, undefined);
  }

  private post(path: string, body: FormObject, idempotencyKey: string): Promise<Json> {
    return this.send('POST', path, formEncode(body), idempotencyKey.slice(0, 255));
  }

  /** One request with a hard timeout. Never logs; errors carry Stripe's enums only. */
  private async send(
    method: 'GET' | 'POST',
    path: string,
    body: string | undefined,
    idempotencyKey: string | undefined,
  ): Promise<Json> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#secretKey}`,
      'stripe-version': STRIPE_API_VERSION,
      accept: 'application/json',
    };
    if (body !== undefined) headers['content-type'] = 'application/x-www-form-urlencoded';
    if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey;
    let response: Response;
    try {
      response = await this.#fetch(`${STRIPE_API_BASE}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (error) {
      const timeout =
        error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new PaymentError('PAYMENT_PROVIDER_UNAVAILABLE', {
        provider: this.id,
        retryable: true,
        details: { reason: timeout ? 'timeout' : 'network' },
      });
    }
    let json: unknown;
    try {
      json = await response.json();
    } catch {
      json = undefined;
    }
    if (response.ok) {
      const object = asObject(json);
      if (object === null) throw this.malformed(response.status);
      return object;
    }
    throw this.errorFor(response.status, asObject(asObject(json)?.error));
  }

  /** Stripe error → `PaymentError` (ADR-0080 §4 table). Never copies Stripe's `message`. */
  private errorFor(httpStatus: number, error: Json | null): PaymentError {
    const type = code(error?.type);
    const stripeCode = code(error?.code);
    const declineCode = code(error?.decline_code);
    const details: Record<string, string | number> = { httpStatus };
    if (type !== null) details.stripeType = type;
    if (stripeCode !== null) details.stripeCode = stripeCode;
    if (declineCode !== null) details.declineCode = declineCode;
    const make = (codeName: PaymentErrorCode, extra: PaymentErrorDetails, retryable?: boolean) =>
      new PaymentError(codeName, {
        provider: this.id,
        ...(retryable === undefined ? {} : { retryable }),
        details: { ...details, ...extra },
      });
    if (
      httpStatus === 429 ||
      type === 'rate_limit_error' ||
      stripeCode === 'rate_limit' ||
      stripeCode === 'lock_timeout'
    ) {
      return make('PAYMENT_PROVIDER_UNAVAILABLE', { reason: 'rate_limited' }, true);
    }
    if (httpStatus === 401 || httpStatus === 403 || type === 'authentication_error') {
      // A wrong, revoked or under-privileged key: a human must fix it.
      return make('PAYMENT_PROVIDER_UNAVAILABLE', { reason: 'key_rejected' }, false);
    }
    if (type === 'idempotency_error' || httpStatus === 409) {
      return make('IDEMPOTENCY_KEY_REUSED', {});
    }
    if (httpStatus === 404 || stripeCode === 'resource_missing') {
      return make('PAYMENT_NOT_FOUND', {});
    }
    if (stripeCode === 'charge_already_refunded' || stripeCode === 'amount_too_large') {
      return make('REFUND_EXCEEDS_CAPTURED', {});
    }
    if (httpStatus >= 500 || type === 'api_error') {
      return make('PAYMENT_PROVIDER_UNAVAILABLE', { reason: 'http_error' }, true);
    }
    if (type === 'card_error') {
      // A decline on a call (we never charge a card directly, so this is unexpected): its codes.
      return make('PAYMENT_PROVIDER_ERROR', { reason: 'card_error' }, false);
    }
    if (type === 'invalid_request_error' || httpStatus === 400) {
      const param = typeof error?.param === 'string' && /^[a-z0-9_[\].]{1,64}$/.test(error.param);
      return make('PAYMENT_INVALID_REQUEST', {
        reason: 'provider_validation',
        ...(param ? { param: error.param as string } : {}),
      });
    }
    return make('PAYMENT_PROVIDER_ERROR', { reason: 'provider_error' });
  }

  // ---------------------------------------------------------------------------------------------
  // Helpers

  private checkoutFrom(session: Json, amount: Money): CheckoutSession {
    const id = typeof session.id === 'string' ? session.id : '';
    const url = httpsUrl(session.url);
    if (!STRIPE_SESSION_ID_PATTERN.test(id) || url === null) throw this.malformed();
    if (session.amount_total !== amount.amountMinor || session.currency !== 'usd') {
      // Stripe would charge something other than what we asked: never send the payer there.
      throw new PaymentError('PAYMENT_PROVIDER_ERROR', {
        provider: this.id,
        details: { reason: 'amount_mismatch' },
      });
    }
    return {
      provider: this.id,
      providerRef: id,
      redirectUrl: url,
      amount,
      status: 'pending',
      expiresAt: isMinor(session.expires_at)
        ? new Date(session.expires_at * 1000).toISOString()
        : null,
    };
  }

  private subscriptionFrom(sub: Json): ProviderSubscription {
    const id = typeof sub.id === 'string' && SUBSCRIPTION_ID.test(sub.id) ? sub.id : null;
    if (id === null) throw this.malformed();
    const mapped = subscriptionMapped(sub);
    return {
      provider: this.id,
      providerRef: id,
      status: mapped.status,
      redirectUrl: null,
      currentPeriodEnd: mapped.periodEnd,
      endedAt: isMinor(sub.ended_at) ? new Date(sub.ended_at * 1000).toISOString() : null,
    };
  }

  private result(
    ref: string,
    amount: Money,
    status: PaymentStatus,
    failureCode: string | null,
    traceId: string | null,
  ): PaymentResult {
    return {
      provider: this.id,
      providerRef: ref,
      status,
      amount,
      refunded: money(0, amount.currency),
      failureCode,
      traceId,
    };
  }

  private checkAmount(actual: Money, expected: Money | undefined): void {
    if (expected !== undefined && !equalMoney(actual, expected)) {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { reason: 'amount_mismatch' },
      });
    }
  }

  private requireUsd(amount: Money): void {
    if (amount.currency !== 'USD') {
      throw new PaymentError('CAPABILITY_NOT_SUPPORTED', {
        provider: this.id,
        details: { capability: `currency:${amount.currency}` },
      });
    }
  }

  private reference(reference: string): string {
    // Stripe's client_reference_id: ≤ 200 chars of letters, digits, `-` and `_`.
    const clean = typeof reference === 'string' ? reference.replace(/[^A-Za-z0-9_-]/g, '_') : '';
    if (clean.length === 0) {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { field: 'reference' },
      });
    }
    return clean.slice(0, 200);
  }

  /** `success_url` carries Stripe's `{CHECKOUT_SESSION_ID}` template; `cancel_url` does not. */
  private returnUrls(returnUrl: string): { success_url: string; cancel_url: string } {
    const base = this.checkedUrl(returnUrl);
    const separator = base.includes('?') ? '&' : '?';
    return {
      success_url: `${base}${separator}session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: base,
    };
  }

  private checkedUrl(value: string): string {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { field: 'returnUrl', reason: 'not_absolute' },
      });
    }
    const allowed = url.protocol === 'https:' || (this.mode === 'test' && url.protocol === 'http:');
    if (!allowed || url.username || url.password || url.hash) {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { field: 'returnUrl', reason: 'https_required' },
      });
    }
    return url.toString();
  }

  private malformed(httpStatus?: number): PaymentError {
    return new PaymentError('PAYMENT_PROVIDER_ERROR', {
      provider: this.id,
      details: {
        reason: 'malformed_response',
        ...(httpStatus === undefined ? {} : { httpStatus }),
      },
    });
  }
}

// -----------------------------------------------------------------------------------------------
// Event mapping (pure; exported for unit tests)

/** The paid-through date and our view of a Stripe subscription object. */
function subscriptionMapped(sub: Json): {
  status: ProviderSubscription['status'];
  periodEnd: string | null;
} {
  const status = sub.status;
  const scheduled = sub.cancel_at_period_end === true || isMinor(sub.cancel_at);
  let mapped: ProviderSubscription['status'] = 'active';
  if (status === 'canceled' || status === 'incomplete_expired' || scheduled) mapped = 'canceled';
  else if (status === 'incomplete') mapped = 'pending';
  return { status: mapped, periodEnd: subscriptionPeriodEnd(sub) };
}

function subscriptionPeriodEnd(sub: Json): string | null {
  const items = asObject(sub.items);
  const data = Array.isArray(items?.data) ? items.data : [];
  let end: number | null = null;
  for (const item of data) {
    const value = asObject(item)?.current_period_end;
    if (isMinor(value) && (end === null || value > end)) end = value;
  }
  return end === null ? null : new Date(end * 1000).toISOString();
}

/** The latest subscription line period end of an invoice (the new paid-through date). */
function invoicePeriodEnd(invoice: Json): string | null {
  const lines = asObject(invoice.lines);
  const data = Array.isArray(lines?.data) ? lines.data : [];
  let end: number | null = null;
  for (const raw of data) {
    const line = asObject(raw);
    const period = asObject(line?.period);
    const value = period?.end;
    if (isMinor(value) && (end === null || value > end)) end = value;
  }
  return end === null ? null : new Date(end * 1000).toISOString();
}

export interface ParsedStripeEvent {
  readonly event: PaymentWebhookEvent;
  /** A payment intent whose invoice (if any) must be looked up (full refunds). */
  readonly lookupInvoiceFor?: string;
}

/**
 * A Stripe `event` body → our normalised event, or `null` when the body is not a Stripe event
 * at all (→ `WEBHOOK_INVALID_PAYLOAD`). Never throws. The mapping (ADR-0080 §5):
 *
 * | Stripe type                                   | our kind              | ref          |
 * | --------------------------------------------- | --------------------- | ------------ |
 * | `checkout.session.completed` (paid)           | `payment.succeeded`   | `cs_…`       |
 * | `checkout.session.completed` (unpaid)         | `payment.pending`     | `cs_…`       |
 * | `checkout.session.async_payment_succeeded`    | `payment.succeeded`   | `cs_…`       |
 * | `checkout.session.async_payment_failed`       | `payment.declined`    | `cs_…`       |
 * | `invoice.paid` (`subscription_create`)        | `payment.succeeded` (initial)  | `in_…` |
 * | `invoice.paid` (`subscription_cycle`)         | `payment.succeeded` (renewal)  | `in_…` |
 * | `invoice.payment_failed` (`subscription_cycle`) | `payment.declined` (renewal) | `in_…` |
 * | `customer.subscription.updated` (cancel set)  | `subscription.canceled` | `sub_…`    |
 * | `customer.subscription.updated` (cancel undone) | `subscription.resumed` | `sub_…`   |
 * | `customer.subscription.deleted`               | `subscription.ended`  | `sub_…`      |
 * | `charge.refunded` (fully refunded)            | `payment.refunded`    | `pi_…`       |
 * | `refund.created` / `.updated` / `.failed`, `charge.refund.updated` (P9-10) | `refund.updated` | `pi_…` |
 * | anything else, partial refunds, non-USD, other billing reasons, mode mismatch | `event.ignored` | object id |
 */
export function parseStripeEvent(body: unknown, mode: StripeMode): ParsedStripeEvent | null {
  const event = asObject(body);
  if (event === null || event.object !== 'event') return null;
  const eventId = event.id;
  const type = event.type;
  const created = event.created;
  const data = asObject(event.data);
  const object = asObject(data?.object);
  if (
    typeof eventId !== 'string' ||
    !EVENT_ID.test(eventId) ||
    typeof type !== 'string' ||
    type.length > 128 ||
    !isMinor(created) ||
    object === null
  ) {
    return null;
  }
  const objectId = typeof object.id === 'string' && OBJECT_ID.test(object.id) ? object.id : eventId;
  const base = {
    provider: 'stripe',
    eventId,
    occurredAt: new Date(created * 1000).toISOString(),
  };
  const ignored = (reason: string): ParsedStripeEvent => ({
    event: {
      ...base,
      providerRef: objectId,
      kind: 'event.ignored',
      purpose: 'initial',
      amount: null,
      ignoredReason: reason,
    },
  });
  if (event.livemode !== (mode === 'live')) return ignored('livemode_mismatch');

  const make = (
    kind: PaymentWebhookKind,
    purpose: PaymentPurpose,
    amount: Money | null,
    extra: Partial<PaymentWebhookEvent> = {},
  ): ParsedStripeEvent => ({
    event: { ...base, providerRef: objectId, kind, purpose, amount, ...extra },
  });
  const usd = (currency: unknown, minor: unknown): Money | null =>
    currency === 'usd' && isMinor(minor) ? money(minor, 'USD') : null;

  switch (type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
    case 'checkout.session.async_payment_failed': {
      if (!STRIPE_SESSION_ID_PATTERN.test(objectId)) return ignored('malformed_object');
      const amount = usd(object.currency, object.amount_total);
      if (amount === null) return ignored('unsupported_currency');
      let kind: PaymentWebhookKind;
      if (type === 'checkout.session.async_payment_failed') kind = 'payment.declined';
      else if (object.payment_status === 'paid' || object.payment_status === 'no_payment_required')
        kind = 'payment.succeeded';
      else kind = 'payment.pending';
      const related = [idOf(object.invoice), idOf(object.payment_intent)].filter(
        (r): r is string => r !== null,
      );
      return make(kind, 'initial', amount, {
        subscriptionRef: matching(idOf(object.subscription), SUBSCRIPTION_ID),
        customerRef: matching(idOf(object.customer), CUSTOMER_ID),
        paymentKey: habitKey(object.metadata),
        relatedRefs: related,
      });
    }
    case 'invoice.paid':
    case 'invoice.payment_failed': {
      const parent = asObject(object.parent);
      const details = asObject(parent?.subscription_details);
      const subscriptionRef = matching(idOf(details?.subscription), SUBSCRIPTION_ID);
      if (subscriptionRef === null) return ignored('not_a_subscription_invoice');
      const reason = object.billing_reason;
      const paid = type === 'invoice.paid';
      const amount = usd(object.currency, paid ? object.amount_paid : object.amount_due);
      if (amount === null) return ignored('unsupported_currency');
      const extra = {
        subscriptionRef,
        customerRef: matching(idOf(object.customer), CUSTOMER_ID),
        paymentKey: habitKey(details?.metadata),
        periodEnd: invoicePeriodEnd(object),
      };
      if (reason === 'subscription_create') {
        // The first payment is the checkout's; a failure there is shown to the payer by Checkout.
        return paid ? make('payment.succeeded', 'initial', amount, extra) : ignored(reason);
      }
      if (reason === 'subscription_cycle') {
        return make(paid ? 'payment.succeeded' : 'payment.declined', 'renewal', amount, extra);
      }
      return ignored('unsupported_billing_reason');
    }
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      if (!SUBSCRIPTION_ID.test(objectId)) return ignored('malformed_object');
      const extra = {
        subscriptionRef: objectId,
        customerRef: matching(idOf(object.customer), CUSTOMER_ID),
        paymentKey: habitKey(object.metadata),
        periodEnd: subscriptionPeriodEnd(object),
      };
      if (type === 'customer.subscription.deleted') {
        return make('subscription.ended', 'renewal', null, extra);
      }
      const previous = asObject(data?.previous_attributes) ?? {};
      const scheduled = object.cancel_at_period_end === true || isMinor(object.cancel_at);
      const touched = 'cancel_at_period_end' in previous || 'cancel_at' in previous;
      if (!touched) return ignored('no_cancel_change');
      const wasScheduled = previous.cancel_at_period_end === true || isMinor(previous.cancel_at);
      if (scheduled && !wasScheduled) return make('subscription.canceled', 'renewal', null, extra);
      if (!scheduled && wasScheduled) return make('subscription.resumed', 'renewal', null, extra);
      return ignored('no_cancel_change');
    }
    case 'refund.created':
    case 'refund.updated':
    case 'refund.failed':
    case 'charge.refund.updated': {
      // P9-10 (ADR-0101): the refund object. The payment is named by its intent (an invoice
      // payment's invoice is looked up like a full refund's); our key comes back in metadata.
      if (!REFUND_ID.test(objectId)) return ignored('malformed_object');
      const amount = usd(object.currency, object.amount);
      if (amount === null) return ignored('unsupported_currency');
      const status = type === 'refund.failed' ? 'failed' : refundStatus(object.status);
      if (status === null) return ignored('unknown_refund_status');
      const intent = matching(idOf(object.payment_intent), PAYMENT_INTENT_ID);
      if (intent === null) return ignored('no_payment_intent');
      const key = asObject(object.metadata)?.habit_refund_key;
      const parsed = make('refund.updated', 'initial', amount, {
        providerRef: intent,
        refund: {
          refundRef: objectId,
          status,
          refundKey: typeof key === 'string' && HABIT_KEY.test(key) ? key : null,
        },
      });
      return { ...parsed, lookupInvoiceFor: intent };
    }
    case 'charge.refunded': {
      if (object.refunded !== true) return ignored('partial_refund');
      const amount = usd(object.currency, object.amount);
      if (amount === null) return ignored('unsupported_currency');
      const intent = idOf(object.payment_intent);
      const ref = intent !== null && OBJECT_ID.test(intent) ? intent : objectId;
      const parsed = make('payment.refunded', 'initial', amount, { providerRef: ref });
      return intent === null ? parsed : { ...parsed, lookupInvoiceFor: ref };
    }
    default:
      return ignored('unhandled_type');
  }
}

// -----------------------------------------------------------------------------------------------
// Small pure helpers

/** Stripe refund status → ours (`requires_action` waits like `pending`); unknown → null. */
function refundStatus(value: unknown): ProviderRefundStatus | null {
  switch (value) {
    case 'pending':
    case 'requires_action':
      return 'pending';
    case 'succeeded':
    case 'failed':
    case 'canceled':
      return value;
    default:
      return null;
  }
}

function asObject(value: unknown): Json | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Json)
    : null;
}

function isMinor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** An id field that may be expanded into an object. */
function idOf(value: unknown): string | null {
  const id = typeof value === 'string' ? value : asObject(value)?.id;
  return typeof id === 'string' && OBJECT_ID.test(id) ? id : null;
}

function matching(value: string | null, pattern: RegExp): string | null {
  return value !== null && pattern.test(value) ? value : null;
}

function code(value: unknown): string | null {
  return typeof value === 'string' && STRIPE_CODE.test(value) ? value : null;
}

function habitKey(metadata: unknown): string | null {
  const value = asObject(metadata)?.habit_key;
  return typeof value === 'string' && HABIT_KEY.test(value) ? value : null;
}

function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function description(value: string | undefined): string {
  const clean = (value ?? STRIPE_DEFAULT_DESCRIPTION).replace(/[\r\n]+/g, ' ').trim();
  return (clean.length > 0 ? clean : STRIPE_DEFAULT_DESCRIPTION).slice(0, 250);
}

/** Stripe's form encoding: `a[b][0][c]=v`; `null` / `undefined` are skipped. */
export function formEncode(body: FormObject): string {
  const params = new URLSearchParams();
  const walk = (prefix: string, value: FormValue): void => {
    if (value === null || value === undefined) return;
    if (Array.isArray(value)) {
      value.forEach((item: FormValue, index: number) => walk(`${prefix}[${index}]`, item));
      return;
    }
    if (typeof value === 'object') {
      for (const [key, inner] of Object.entries(value as FormObject)) {
        walk(prefix ? `${prefix}[${key}]` : key, inner);
      }
      return;
    }
    params.append(prefix, String(value));
  };
  walk('', body);
  return params.toString();
}
