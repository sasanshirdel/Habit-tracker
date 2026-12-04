import { createHash } from 'node:crypto';
import {
  defineCapabilities,
  requireCapability,
  type PaymentCapabilityProfile,
} from '../capabilities.js';
import { PaymentError } from '../errors.js';
import { equalMoney, money, subtractMoney, type Money } from '../money.js';
import type {
  CancelSubscriptionInput,
  CheckoutSession,
  CreateCheckoutInput,
  CreateSubscriptionInput,
  GetPaymentStatusInput,
  PaymentAdapter,
  PaymentPurpose,
  PaymentResult,
  PaymentStatus,
  PaymentWebhookEvent,
  PaymentWebhookKind,
  ProviderSubscription,
  RefundInput,
  RefundResult,
  VerifyReturnInput,
  WebhookRequest,
  WebhookSignatureVerifier,
} from '../types.js';
import { PAYMENT_WEBHOOK_KINDS, PAYMENT_PURPOSES } from '../types.js';

/**
 * `PAYMENTS_PROVIDER=fake` (ADR-0077 §6): a deterministic, in-memory adapter for tests and local
 * development. **No network, no real money, no vendor code.** Refused with `NODE_ENV=production`
 * (`resolvePaymentsConfig`).
 *
 * Scriptable: the outcome of each checkout is chosen by `script(reference, outcome)` or by the
 * `outcomeFor` option (default: every payment succeeds on verify). Pending payments settle with
 * {@link FakePaymentAdapter.settle}; provider-style webhooks come from
 * {@link FakePaymentAdapter.webhook}, signed with a fixed digest so the P9-07 hook point is
 * exercised without a secret.
 */
export type FakeOutcome = 'succeed' | 'decline' | 'pending' | 'cancel';

export const FAKE_SIGNATURE_HEADER = 'x-fake-signature';
const FAKE_SIGNING_SALT = 'habit-fake-payments-v1'; // not a secret: the fake is test/dev only

export const FAKE_PAYMENT_CAPABILITIES: PaymentCapabilityProfile = defineCapabilities({
  features: [
    'one_time',
    'recurring',
    'refund_partial',
    'webhooks',
    'redirect_verify',
    'native_idempotency',
  ],
  currencies: ['IRR', 'USD'],
  regions: ['IR', 'US'],
});

export interface FakePaymentAdapterOptions {
  /** Override the declared capabilities (e.g. an Iran-like redirect-only profile in tests). */
  capabilities?: PaymentCapabilityProfile;
  /** Outcome per checkout when no `script` entry matches its `reference`. */
  outcomeFor?: (input: CreateCheckoutInput) => FakeOutcome;
  /** Clock for timestamps (deterministic tests). */
  now?: () => Date;
}

interface FakePayment {
  providerRef: string;
  reference: string;
  purpose: PaymentPurpose;
  amount: Money;
  refunded: Money;
  status: PaymentStatus;
  outcome: FakeOutcome;
  verified: boolean;
}

function fakeDigest(body: string): string {
  return createHash('sha256').update(`${FAKE_SIGNING_SALT}:${body}`).digest('hex');
}

/** The fake's signature check: the hook point P9-07 replaces with real HMAC verification. */
export const fakeWebhookVerifier: WebhookSignatureVerifier = {
  verify(request) {
    const signature = request.headers[FAKE_SIGNATURE_HEADER];
    return typeof signature === 'string' && signature === fakeDigest(request.rawBody);
  },
};

export class FakePaymentAdapter implements PaymentAdapter {
  readonly id = 'fake';
  readonly enabled = true;
  readonly capabilities: PaymentCapabilityProfile;

  private readonly payments = new Map<string, FakePayment>();
  private readonly subscriptions = new Map<string, ProviderSubscription>();
  private readonly idempotency = new Map<string, { fingerprint: string; result: unknown }>();
  private readonly scripted = new Map<string, FakeOutcome>();
  private readonly outcomeFor: (input: CreateCheckoutInput) => FakeOutcome;
  private readonly now: () => Date;
  private sequence = 0;
  private eventSequence = 0;

  constructor(options: FakePaymentAdapterOptions = {}) {
    this.capabilities = options.capabilities ?? FAKE_PAYMENT_CAPABILITIES;
    this.outcomeFor = options.outcomeFor ?? (() => 'succeed');
    this.now = options.now ?? (() => new Date());
  }

  /** Scripts the outcome of the next checkout(s) with this `reference`. */
  script(reference: string, outcome: FakeOutcome): this {
    this.scripted.set(reference, outcome);
    return this;
  }

  /** Settles a pending payment (as if the bank answered later). */
  settle(providerRef: string, outcome: Exclude<FakeOutcome, 'pending'>): void {
    const payment = this.find(providerRef);
    if (payment.status !== 'pending') return;
    payment.outcome = outcome;
    payment.status = statusOf(outcome);
  }

  /** A signed provider-style webhook for a known payment (or subscription renewal). */
  webhook(
    providerRef: string,
    kind: PaymentWebhookKind,
    opts: { purpose?: PaymentPurpose; tamper?: boolean } = {},
  ): WebhookRequest {
    const payment = this.payments.get(providerRef);
    this.eventSequence += 1;
    const body = JSON.stringify({
      id: `fake_evt_${String(this.eventSequence).padStart(6, '0')}`,
      type: kind,
      ref: providerRef,
      purpose: opts.purpose ?? payment?.purpose ?? 'renewal',
      amount: payment ? payment.amount : null,
      at: this.now().toISOString(),
    });
    const signature = fakeDigest(body);
    return {
      rawBody: body,
      headers: {
        'content-type': 'application/json',
        [FAKE_SIGNATURE_HEADER]: opts.tamper ? signature.replace(/^./, 'x') : signature,
      },
    };
  }

  createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
    return this.once('checkout', input, () => {
      requireCapability(this.capabilities, 'one_time', this.id);
      const providerRef = this.nextRef('pay');
      const outcome = this.scripted.get(input.reference) ?? this.outcomeFor(input);
      this.payments.set(providerRef, {
        providerRef,
        reference: input.reference,
        purpose: input.purpose,
        amount: input.amount,
        refunded: money(0, input.amount.currency),
        status: 'pending',
        outcome,
        verified: false,
      });
      const session: CheckoutSession = {
        provider: this.id,
        providerRef,
        redirectUrl: `https://payments.fake.invalid/checkout/${providerRef}`,
        amount: input.amount,
        status: 'pending',
        expiresAt: null,
      };
      return session;
    });
  }

  verifyReturn(input: VerifyReturnInput): Promise<PaymentResult> {
    return this.once('verify', input, () => {
      const payment = this.find(input.providerRef);
      // The browser's return parameters are ignored for the outcome (never trust a redirect):
      // only this adapter's own state — the "server-side verify" — decides.
      if (!equalMoney(payment.amount, input.expectedAmount)) {
        throw new PaymentError('PAYMENT_INVALID_REQUEST', {
          provider: this.id,
          details: { reason: 'amount_mismatch' },
        });
      }
      if (!payment.verified && payment.status === 'pending' && payment.outcome !== 'pending') {
        payment.status = statusOf(payment.outcome);
      }
      payment.verified = true;
      return this.result(payment);
    });
  }

  getPaymentStatus(input: GetPaymentStatusInput): Promise<PaymentResult> {
    try {
      return Promise.resolve(this.result(this.find(input.providerRef)));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  refund(input: RefundInput): Promise<RefundResult> {
    return this.once('refund', input, () => {
      const payment = this.find(input.providerRef);
      if (payment.status !== 'succeeded' && payment.status !== 'partially_refunded') {
        throw new PaymentError('PAYMENT_INVALID_REQUEST', {
          provider: this.id,
          details: { reason: 'not_refundable', status: payment.status },
        });
      }
      const remaining = subtractMoney(payment.amount, payment.refunded);
      const amount = input.amount ?? remaining;
      if (amount.currency !== payment.amount.currency) {
        throw new PaymentError('PAYMENT_INVALID_REQUEST', {
          provider: this.id,
          details: { reason: 'currency_mismatch' },
        });
      }
      if (amount.amountMinor > remaining.amountMinor) {
        throw new PaymentError('REFUND_EXCEEDS_CAPTURED', { provider: this.id });
      }
      payment.refunded = money(payment.refunded.amountMinor + amount.amountMinor, amount.currency);
      payment.status = equalMoney(payment.refunded, payment.amount)
        ? 'refunded'
        : 'partially_refunded';
      const refund: RefundResult = {
        provider: this.id,
        providerRef: payment.providerRef,
        refundRef: this.nextRef('re'),
        status: 'succeeded',
        amount,
        payment: this.result(payment),
      };
      return refund;
    });
  }

  createSubscription(input: CreateSubscriptionInput): Promise<ProviderSubscription> {
    return this.once('subscribe', input, () => {
      requireCapability(this.capabilities, 'recurring', this.id);
      const providerRef = this.nextRef('sub');
      const subscription: ProviderSubscription = {
        provider: this.id,
        providerRef,
        status: 'active',
        redirectUrl: `https://payments.fake.invalid/subscribe/${providerRef}`,
      };
      this.subscriptions.set(providerRef, subscription);
      return subscription;
    });
  }

  cancelSubscription(input: CancelSubscriptionInput): Promise<ProviderSubscription> {
    return this.once('unsubscribe', input, () => {
      requireCapability(this.capabilities, 'recurring', this.id);
      const existing = this.subscriptions.get(input.providerRef);
      if (!existing) throw new PaymentError('PAYMENT_NOT_FOUND', { provider: this.id });
      const canceled: ProviderSubscription = { ...existing, status: 'canceled', redirectUrl: null };
      this.subscriptions.set(input.providerRef, canceled);
      return canceled;
    });
  }

  parseWebhook(request: WebhookRequest): Promise<PaymentWebhookEvent> {
    try {
      requireCapability(this.capabilities, 'webhooks', this.id);
      // Signature first, body second (P9-07 hook point).
      if (!fakeWebhookVerifier.verify(request)) {
        throw new PaymentError('WEBHOOK_SIGNATURE_INVALID', { provider: this.id });
      }
      return Promise.resolve(this.parseBody(request.rawBody));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  private parseBody(rawBody: string): PaymentWebhookEvent {
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      throw new PaymentError('WEBHOOK_INVALID_PAYLOAD', { provider: this.id });
    }
    const b = body as Record<string, unknown>;
    if (
      typeof b.id !== 'string' ||
      typeof b.ref !== 'string' ||
      typeof b.at !== 'string' ||
      !(PAYMENT_WEBHOOK_KINDS as readonly unknown[]).includes(b.type) ||
      !(PAYMENT_PURPOSES as readonly unknown[]).includes(b.purpose)
    ) {
      throw new PaymentError('WEBHOOK_INVALID_PAYLOAD', { provider: this.id });
    }
    const amount = b.amount as Money | null;
    return {
      provider: this.id,
      providerRef: b.ref,
      eventId: b.id,
      kind: b.type as PaymentWebhookKind,
      purpose: b.purpose as PaymentPurpose,
      amount: amount ? money(amount.amountMinor, amount.currency) : null,
      occurredAt: b.at,
    };
  }

  private find(providerRef: string): FakePayment {
    const payment = this.payments.get(providerRef);
    if (!payment) throw new PaymentError('PAYMENT_NOT_FOUND', { provider: this.id });
    return payment;
  }

  private result(payment: FakePayment): PaymentResult {
    return {
      provider: this.id,
      providerRef: payment.providerRef,
      status: payment.status,
      amount: payment.amount,
      refunded: payment.refunded,
      failureCode:
        payment.status === 'declined'
          ? 'card_declined'
          : payment.status === 'canceled'
            ? 'canceled_by_payer'
            : null,
      traceId: payment.status === 'succeeded' ? `trace_${payment.providerRef}` : null,
    };
  }

  private nextRef(prefix: string): string {
    this.sequence += 1;
    return `fake_${prefix}_${String(this.sequence).padStart(6, '0')}`;
  }

  /** Idempotency: same key + same request → the first result; same key + other request → error. */
  private once<I extends { idempotencyKey: string }, R>(
    operation: string,
    input: I,
    run: () => R,
  ): Promise<R> {
    try {
      const { idempotencyKey, ...rest } = input;
      const fingerprint = JSON.stringify([operation, rest]);
      const scopedKey = `${operation}:${idempotencyKey}`;
      const previous = this.idempotency.get(scopedKey);
      if (previous) {
        if (previous.fingerprint !== fingerprint) {
          throw new PaymentError('IDEMPOTENCY_KEY_REUSED', { provider: this.id });
        }
        return Promise.resolve(previous.result as R);
      }
      const result = run();
      this.idempotency.set(scopedKey, { fingerprint, result });
      return Promise.resolve(result);
    } catch (error) {
      return Promise.reject(error);
    }
  }
}

function statusOf(outcome: FakeOutcome): PaymentStatus {
  switch (outcome) {
    case 'succeed':
      return 'succeeded';
    case 'decline':
      return 'declined';
    case 'cancel':
      return 'canceled';
    case 'pending':
      return 'pending';
  }
}
