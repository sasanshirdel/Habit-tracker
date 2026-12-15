import { defineCapabilities, type PaymentCapabilityProfile } from '../capabilities.js';
import { PaymentError, type PaymentErrorDetails } from '../errors.js';
import { equalMoney, money, type Money } from '../money.js';
import type {
  CheckoutSession,
  CreateCheckoutInput,
  GetPaymentStatusInput,
  PaymentAdapter,
  PaymentResult,
  ProviderSubscription,
  RefundLookup,
  RefundResult,
  VerifyReturnInput,
  WebhookVerification,
} from '../types.js';

/**
 * `zarinpal` — the Iranian gateway chosen by the owner on 2026-12-05 (backlog P9-05, ADR-0079).
 * Zarinpal REST **v4** over Node's built-in `fetch`: **no SDK, no dependency**.
 *
 * Flow (redirect + server-side verify; no signed webhooks, no recurring, IRR only):
 * 1. `createCheckout` → `POST /pg/v4/payment/request.json` (`merchant_id`, `amount`, **explicit
 *    `currency`**, `callback_url`, `description`, `metadata { order_id, auto_verify: false }`)
 *    → `authority`; the browser goes to `/pg/StartPay/{authority}`.
 * 2. Zarinpal sends the browser back to `callback_url?Authority=…&Status=OK|NOK`. The query is
 *    **never trusted**: `Status` is ignored, the authority only identifies the payment.
 * 3. `verifyReturn` / `getPaymentStatus` → `POST /pg/v4/payment/verify.json` (`merchant_id`,
 *    `amount`, `authority`): `100` paid (first verify), `101` paid and already verified — both
 *    `succeeded`; `-50` the amount differs → `PAYMENT_INVALID_REQUEST` (`amount_mismatch`), never
 *    success; `-51` not paid → `POST /pg/v4/payment/inquiry.json` tells `IN_BANK` (still paying →
 *    `pending`), `FAILED` (→ `declined`) or `REVERSED` (→ `canceled`).
 *
 * `auto_verify: false` keeps capture in our hands: Zarinpal only settles a payment we verified
 * with **our** amount, and an unverified one is returned to the payer by Zarinpal.
 *
 * Money: we keep IRR whole rials ({@link Money}); the amount on the wire is in the configured
 * Zarinpal currency — `IRR` (default, sent as rials) or `IRT` (Toman = rials ÷ 10, refused unless
 * whole). The currency is always sent explicitly, never left to the merchant panel's default.
 *
 * Secrets: the merchant id is held in a private field, sent only in request bodies to the
 * configured host, and never placed in a result, an error or a log. `card_pan` / `card_hash` from
 * verify are dropped on the spot. Errors carry Zarinpal's numeric code only.
 */
export type ZarinpalMode = 'sandbox' | 'production';
export type ZarinpalWireCurrency = 'IRR' | 'IRT';

/** Hosts from Zarinpal's docs (ADR-0079 lists the pages used). */
export const ZARINPAL_HOSTS: Readonly<Record<ZarinpalMode, string>> = Object.freeze({
  sandbox: 'https://sandbox.zarinpal.com',
  production: 'https://payment.zarinpal.com',
});

export const ZARINPAL_PATHS = Object.freeze({
  request: '/pg/v4/payment/request.json',
  verify: '/pg/v4/payment/verify.json',
  inquiry: '/pg/v4/payment/inquiry.json',
  startPay: '/pg/StartPay/',
});

/** One-time charges confirmed by a server-side verify; IRR only; no webhooks, recurring, refunds. */
export const ZARINPAL_CAPABILITIES: PaymentCapabilityProfile = defineCapabilities({
  features: ['one_time', 'redirect_verify'],
  currencies: ['IRR'],
  regions: ['IR'],
});

/** Zarinpal's documented ceiling (error -41): 100,000,000 Toman = 1,000,000,000 rials. */
export const ZARINPAL_MAX_AMOUNT_RIALS = 1_000_000_000;
export const ZARINPAL_DEFAULT_TIMEOUT_MS = 10_000;
/** Zarinpal's limit on `description` (error -9). */
export const ZARINPAL_MAX_DESCRIPTION = 500;
export const ZARINPAL_DEFAULT_DESCRIPTION = 'Habit Tracker subscription';
/** A merchant id is a 36-character UUID (Zarinpal: «کد ۳۶ کاراکتری اختصاصی پذیرنده»). */
export const ZARINPAL_MERCHANT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Authorities are opaque alphanumerics (36 chars today; sandbox ones start with `S`). */
export const ZARINPAL_AUTHORITY_PATTERN = /^[A-Za-z0-9]{8,64}$/;

const IDEMPOTENCY_TTL_MS = 3_600_000;
const MAX_REMEMBERED = 1_000;

export interface ZarinpalAdapterOptions {
  readonly merchantId: string;
  readonly mode: ZarinpalMode;
  readonly currency?: ZarinpalWireCurrency;
  readonly timeoutMs?: number;
  /** HTTP layer; defaults to the global `fetch`, looked up at call time (tests stub it). */
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

interface ZarinpalReply {
  readonly code: number;
  readonly data: Record<string, unknown>;
}

interface Remembered<T> {
  readonly at: number;
  readonly fingerprint: string;
  readonly result: Promise<T>;
}

export class ZarinpalPaymentAdapter implements PaymentAdapter {
  readonly id = 'zarinpal';
  readonly enabled = true;
  readonly capabilities = ZARINPAL_CAPABILITIES;
  readonly mode: ZarinpalMode;
  readonly wireCurrency: ZarinpalWireCurrency;
  readonly host: string;

  readonly #merchantId: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  /** createCheckout replays (per process; the durable key is `payments.idempotency_key`). */
  readonly #checkouts = new Map<string, Remembered<CheckoutSession>>();
  /** authority → the amount we asked for (per process; a local guard before verify). */
  readonly #amounts = new Map<string, { at: number; amount: Money }>();

  constructor(options: ZarinpalAdapterOptions) {
    if (!ZARINPAL_MERCHANT_ID_PATTERN.test(options.merchantId)) {
      // Names the setting, never the value.
      throw new Error('PAYMENTS_ZARINPAL_MERCHANT_ID must be a 36-character UUID.');
    }
    this.#merchantId = options.merchantId;
    this.mode = options.mode;
    this.wireCurrency = options.currency ?? 'IRR';
    this.host = ZARINPAL_HOSTS[options.mode];
    this.#timeoutMs = options.timeoutMs ?? ZARINPAL_DEFAULT_TIMEOUT_MS;
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#now = options.now ?? (() => Date.now());
  }

  /** Never serialise the merchant id (it lives in a private field; this keeps logs tidy too). */
  toJSON(): Record<string, unknown> {
    return { id: this.id, mode: this.mode, wireCurrency: this.wireCurrency, host: this.host };
  }

  createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
    const { idempotencyKey, ...rest } = input;
    const fingerprint = JSON.stringify(rest);
    this.prune(this.#checkouts);
    const previous = this.#checkouts.get(idempotencyKey);
    if (previous) {
      if (previous.fingerprint !== fingerprint) {
        return Promise.reject(new PaymentError('IDEMPOTENCY_KEY_REUSED', { provider: this.id }));
      }
      return previous.result;
    }
    const result = this.requestPayment(input);
    this.remember(this.#checkouts, idempotencyKey, { at: this.#now(), fingerprint, result });
    // A failed request may be retried with the same key.
    void result.catch(() => this.#checkouts.delete(idempotencyKey));
    return result;
  }

  async verifyReturn(input: VerifyReturnInput): Promise<PaymentResult> {
    // `input.returnParams` (Authority, Status) is deliberately not read: the authority arrives as
    // `providerRef`, and the outcome comes from Zarinpal's verify only.
    return this.settle(input.providerRef, input.expectedAmount);
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<PaymentResult> {
    if (input.expectedAmount === undefined) {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { field: 'expectedAmount', reason: 'required_by_provider' },
      });
    }
    return this.settle(input.providerRef, input.expectedAmount);
  }

  refund(): Promise<RefundResult> {
    return this.unsupported('refund_full');
  }

  retrieveRefund(): Promise<RefundLookup> {
    return this.unsupported('refund_full');
  }

  createSubscription(): Promise<ProviderSubscription> {
    return this.unsupported('recurring');
  }

  cancelSubscription(): Promise<ProviderSubscription> {
    return this.unsupported('recurring');
  }

  getSubscription(): Promise<ProviderSubscription> {
    return this.unsupported('recurring');
  }

  createPortalSession(): Promise<never> {
    return this.unsupported('customer_portal');
  }

  verifyWebhook(): WebhookVerification {
    return { ok: false, reason: 'unsupported' };
  }

  parseWebhook(): Promise<never> {
    return this.unsupported('webhooks');
  }

  /** The amount Zarinpal receives, in the configured wire currency. */
  wireAmount(amount: Money): number {
    if (amount.currency !== 'IRR') {
      throw new PaymentError('CAPABILITY_NOT_SUPPORTED', {
        provider: this.id,
        details: { capability: `currency:${amount.currency}` },
      });
    }
    if (amount.amountMinor > ZARINPAL_MAX_AMOUNT_RIALS) {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { field: 'amount.amountMinor', reason: 'above_provider_maximum' },
      });
    }
    if (this.wireCurrency === 'IRR') return amount.amountMinor;
    if (amount.amountMinor % 10 !== 0) {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { field: 'amount.amountMinor', reason: 'not_whole_toman' },
      });
    }
    return amount.amountMinor / 10;
  }

  private async requestPayment(input: CreateCheckoutInput): Promise<CheckoutSession> {
    const amount = this.wireAmount(input.amount);
    const callbackUrl = this.callbackUrl(input.returnUrl);
    if (typeof input.reference !== 'string' || input.reference.length === 0) {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { field: 'reference' },
      });
    }
    const description = (input.description ?? ZARINPAL_DEFAULT_DESCRIPTION)
      .replace(/[\r\n]+/g, ' ')
      .slice(0, ZARINPAL_MAX_DESCRIPTION);
    const reply = await this.post(ZARINPAL_PATHS.request, {
      merchant_id: this.#merchantId,
      amount,
      currency: this.wireCurrency,
      callback_url: callbackUrl,
      description,
      // Our opaque subject reference only — no mobile, no email (data minimisation).
      metadata: { order_id: input.reference.slice(0, 255), auto_verify: false },
    });
    if (reply.code !== 100) throw this.errorFor(reply.code);
    const authority = reply.data.authority;
    if (typeof authority !== 'string' || !ZARINPAL_AUTHORITY_PATTERN.test(authority)) {
      throw new PaymentError('PAYMENT_PROVIDER_ERROR', {
        provider: this.id,
        details: { reason: 'malformed_response' },
      });
    }
    this.prune(this.#amounts);
    this.remember(this.#amounts, authority, { at: this.#now(), amount: input.amount });
    return {
      provider: this.id,
      providerRef: authority,
      redirectUrl: `${this.host}${ZARINPAL_PATHS.startPay}${authority}`,
      amount: input.amount,
      status: 'pending',
      expiresAt: null,
    };
  }

  /** Verify (and, when Zarinpal says "not paid", inquiry) — the only source of an outcome. */
  private async settle(authority: string, expected: Money): Promise<PaymentResult> {
    if (!ZARINPAL_AUTHORITY_PATTERN.test(authority)) {
      throw new PaymentError('PAYMENT_NOT_FOUND', { provider: this.id });
    }
    const asked = this.#amounts.get(authority);
    if (asked && !equalMoney(asked.amount, expected)) {
      // We know what we asked for: refuse before Zarinpal could capture a different amount.
      throw this.amountMismatch();
    }
    const amount = this.wireAmount(expected);
    const verified = await this.post(ZARINPAL_PATHS.verify, {
      merchant_id: this.#merchantId,
      amount,
      authority,
    });
    if (verified.code === 100 || verified.code === 101) {
      // card_pan / card_hash / fee are dropped here: we keep the bank trace id only.
      const refId = verified.data.ref_id;
      const traceId =
        (typeof refId === 'number' && Number.isSafeInteger(refId)) ||
        (typeof refId === 'string' && /^\d{1,32}$/.test(refId))
          ? String(refId)
          : null;
      return this.result(authority, expected, 'succeeded', null, traceId);
    }
    if (verified.code !== -51) throw this.errorFor(verified.code);

    // -51 "not paid": ask what that means right now (read-only; never used to confirm).
    const inquiry = await this.post(ZARINPAL_PATHS.inquiry, {
      merchant_id: this.#merchantId,
      authority,
    });
    if (inquiry.code !== 100) throw this.errorFor(inquiry.code);
    switch (inquiry.data.status) {
      case 'FAILED':
        return this.result(authority, expected, 'declined', 'payment_failed', null);
      case 'REVERSED':
        // Only reachable for a payment we never verified as paid (so never granted): the money is
        // back with the payer — a canceled payment, not a refund of something we sold.
        return this.result(authority, expected, 'canceled', 'reversed', null);
      default:
        // IN_BANK (the payer is still at the bank) or a PAID/VERIFIED race with our verify:
        // pending — the next verify (callback or reconciliation) decides.
        return this.result(authority, expected, 'pending', null, null);
    }
  }

  private result(
    authority: string,
    amount: Money,
    status: PaymentResult['status'],
    failureCode: string | null,
    traceId: string | null,
  ): PaymentResult {
    return {
      provider: this.id,
      providerRef: authority,
      status,
      amount,
      refunded: money(0, amount.currency),
      failureCode,
      traceId,
    };
  }

  private callbackUrl(returnUrl: string): string {
    let url: URL;
    try {
      url = new URL(returnUrl);
    } catch {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { field: 'returnUrl', reason: 'not_absolute' },
      });
    }
    const allowed =
      url.protocol === 'https:' || (this.mode === 'sandbox' && url.protocol === 'http:');
    if (!allowed || url.username || url.password || url.hash) {
      throw new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: { field: 'returnUrl', reason: 'https_required' },
      });
    }
    return url.toString();
  }

  /** One JSON POST with a hard timeout. Never logs; errors carry codes only. */
  private async post(path: string, body: Record<string, unknown>): Promise<ZarinpalReply> {
    let response: Response;
    try {
      response = await this.#fetch(`${this.host}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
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
    const code = replyCode(json);
    if (code === null) {
      if (response.status >= 500 || response.status === 429) {
        throw new PaymentError('PAYMENT_PROVIDER_UNAVAILABLE', {
          provider: this.id,
          retryable: true,
          details: { reason: 'http_error', httpStatus: response.status },
        });
      }
      throw new PaymentError('PAYMENT_PROVIDER_ERROR', {
        provider: this.id,
        details: { reason: 'malformed_response', httpStatus: response.status },
      });
    }
    const data = (json as { data?: unknown }).data;
    return {
      code,
      data:
        data !== null && typeof data === 'object' && !Array.isArray(data) ? (data as never) : {},
    };
  }

  private amountMismatch(): PaymentError {
    return new PaymentError('PAYMENT_INVALID_REQUEST', {
      provider: this.id,
      details: { reason: 'amount_mismatch' },
    });
  }

  /** Zarinpal error code → `PaymentError` (ADR-0079 §4 table). */
  private errorFor(code: number): PaymentError {
    const details = (extra: PaymentErrorDetails): PaymentErrorDetails => ({
      zarinpalCode: code,
      ...extra,
    });
    if (code === -50) return this.amountMismatch();
    if (code === -9 || code === -40 || code === -41) {
      return new PaymentError('PAYMENT_INVALID_REQUEST', {
        provider: this.id,
        details: details({ reason: 'provider_validation' }),
      });
    }
    if (code === -12) {
      return new PaymentError('PAYMENT_PROVIDER_UNAVAILABLE', {
        provider: this.id,
        retryable: true,
        details: details({ reason: 'rate_limited' }),
      });
    }
    if (code === -10 || code === -11 || (code <= -13 && code >= -19)) {
      // Merchant id, IP, callback domain, suspension or account level: a human must fix it.
      return new PaymentError('PAYMENT_PROVIDER_UNAVAILABLE', {
        provider: this.id,
        retryable: false,
        details: details({ reason: 'merchant_rejected' }),
      });
    }
    if (code === -53 || code === -54 || code === -55) {
      return new PaymentError('PAYMENT_NOT_FOUND', { provider: this.id, details: details({}) });
    }
    return new PaymentError('PAYMENT_PROVIDER_ERROR', {
      provider: this.id,
      retryable: code === -52,
      details: details({ reason: 'provider_error' }),
    });
  }

  private unsupported(capability: string): Promise<never> {
    return Promise.reject(
      new PaymentError('CAPABILITY_NOT_SUPPORTED', { provider: this.id, details: { capability } }),
    );
  }

  private remember<T>(map: Map<string, T>, key: string, value: T): void {
    map.set(key, value);
    while (map.size > MAX_REMEMBERED) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private prune(map: Map<string, { at: number }>): void {
    const cutoff = this.#now() - IDEMPOTENCY_TTL_MS;
    for (const [key, value] of map) {
      if (value.at >= cutoff) break; // insertion order = age order
      map.delete(key);
    }
  }
}

/**
 * The numeric code of a Zarinpal reply, or `null` when the body is not one. Success bodies carry
 * `data.code`; error bodies carry `errors.code`, or (inquiry) `errors.<field>: [message, "-54"]`.
 */
export function replyCode(json: unknown): number | null {
  if (json === null || typeof json !== 'object') return null;
  const { data, errors } = json as { data?: unknown; errors?: unknown };
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const code = (data as { code?: unknown }).code;
    if (typeof code === 'number' && Number.isInteger(code)) return code;
  }
  if (errors !== null && typeof errors === 'object' && !Array.isArray(errors)) {
    const code = (errors as { code?: unknown }).code;
    if (typeof code === 'number' && Number.isInteger(code)) return code;
    if (typeof code === 'string' && /^-?\d{1,4}$/.test(code)) return Number(code);
    for (const value of Object.values(errors as Record<string, unknown>)) {
      if (!Array.isArray(value)) continue;
      for (const item of value) {
        if (typeof item === 'string' && /^-\d{1,4}$/.test(item)) return Number(item);
        if (typeof item === 'number' && Number.isInteger(item) && item < 0) return item;
      }
    }
  }
  return null;
}
