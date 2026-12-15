import { requireCapability, supports, type CapabilityQuery } from './capabilities.js';
import { isPaymentError, PaymentError } from './errors.js';
import { assertMoney } from './money.js';
import type {
  CancelSubscriptionInput,
  CreateCheckoutInput,
  CreatePortalSessionInput,
  CreateSubscriptionInput,
  GetPaymentStatusInput,
  GetSubscriptionInput,
  PaymentAdapter,
  PaymentGateway,
  RefundInput,
  RetrieveRefundInput,
  VerifyReturnInput,
  WebhookRequest,
} from './types.js';

/** Idempotency keys: 8–128 chars of `[A-Za-z0-9._:-]` (same alphabet as P8 idempotency keys). */
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/** One metadata-only log line per call. No amounts' owners, no refs' payloads, never card data. */
export interface PaymentCallEvent {
  readonly provider: string;
  readonly operation: string;
  readonly outcome: 'ok' | 'error';
  readonly status?: string;
  readonly errorCode?: string;
  readonly currency?: string;
  readonly durationMs: number;
}

export interface PaymentGatewayDeps {
  readonly log?: (event: PaymentCallEvent) => void;
  readonly now?: () => number;
}

function requireKey(key: unknown): void {
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(key)) {
    throw new PaymentError('PAYMENT_INVALID_REQUEST', {
      details: { field: 'idempotencyKey', reason: 'missing_or_malformed' },
    });
  }
}

function requireRef(ref: unknown): void {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 256) {
    throw new PaymentError('PAYMENT_INVALID_REQUEST', { details: { field: 'providerRef' } });
  }
}

/**
 * Wraps an adapter in the guarded {@link PaymentGateway} (ADR-0077 §4): every call is checked
 * against the declared capabilities, money and idempotency keys are validated before the adapter
 * sees them, unknown failures become `PAYMENT_PROVIDER_ERROR`, and each call logs one
 * metadata-only {@link PaymentCallEvent}. A disabled adapter (`none`) answers
 * `PAYMENT_PROVIDER_UNAVAILABLE` before any capability check, so callers get one clear signal.
 */
export function createPaymentGateway(
  adapter: PaymentAdapter,
  deps: PaymentGatewayDeps = {},
): PaymentGateway {
  const now = deps.now ?? (() => Date.now());
  const caps = adapter.capabilities;

  async function call<T>(
    operation: string,
    currency: string | undefined,
    guard: () => void,
    run: () => Promise<T>,
  ): Promise<T> {
    const started = now();
    try {
      if (!adapter.enabled) {
        throw new PaymentError('PAYMENT_PROVIDER_UNAVAILABLE', {
          provider: adapter.id,
          retryable: false,
          details: { reason: 'disabled' },
        });
      }
      guard();
      const result = await run();
      const status = (result as { status?: unknown }).status;
      deps.log?.({
        provider: adapter.id,
        operation,
        outcome: 'ok',
        ...(typeof status === 'string' ? { status } : {}),
        ...(currency === undefined ? {} : { currency }),
        durationMs: now() - started,
      });
      return result;
    } catch (error) {
      const failure = isPaymentError(error)
        ? error
        : new PaymentError('PAYMENT_PROVIDER_ERROR', { provider: adapter.id });
      deps.log?.({
        provider: adapter.id,
        operation,
        outcome: 'error',
        errorCode: failure.code,
        ...(currency === undefined ? {} : { currency }),
        durationMs: now() - started,
      });
      throw failure;
    }
  }

  const gateway: PaymentGateway = {
    id: adapter.id,
    enabled: adapter.enabled,
    capabilities: caps,
    supports: (query: CapabilityQuery) => adapter.enabled && supports(caps, query),

    createCheckout: (input: CreateCheckoutInput) =>
      call(
        'createCheckout',
        input.amount?.currency,
        () => {
          requireKey(input.idempotencyKey);
          assertMoney(input.amount);
          requireCapability(caps, 'one_time', adapter.id);
          requireCapability(caps, { currency: input.amount.currency }, adapter.id);
          if (!supports(caps, 'redirect_verify') && !supports(caps, 'webhooks')) {
            requireCapability(caps, 'redirect_verify', adapter.id);
          }
        },
        () => adapter.createCheckout(input),
      ),

    verifyReturn: (input: VerifyReturnInput) =>
      call(
        'verifyReturn',
        input.expectedAmount?.currency,
        () => {
          requireKey(input.idempotencyKey);
          requireRef(input.providerRef);
          assertMoney(input.expectedAmount, { field: 'expectedAmount' });
          requireCapability(caps, 'redirect_verify', adapter.id);
        },
        () => adapter.verifyReturn(input),
      ),

    getPaymentStatus: (input: GetPaymentStatusInput) =>
      call(
        'getPaymentStatus',
        input.expectedAmount?.currency,
        () => {
          requireRef(input.providerRef);
          if (input.expectedAmount !== undefined) {
            assertMoney(input.expectedAmount, { field: 'expectedAmount' });
          }
        },
        () => adapter.getPaymentStatus(input),
      ),

    refund: (input: RefundInput) =>
      call(
        'refund',
        input.amount?.currency,
        () => {
          requireKey(input.idempotencyKey);
          requireRef(input.providerRef);
          if (input.amount === undefined) {
            requireCapability(caps, 'refund_full', adapter.id);
          } else {
            assertMoney(input.amount);
            requireCapability(caps, 'refund_partial', adapter.id);
          }
        },
        () => adapter.refund(input),
      ),

    // P9-10 part 2 (ADR-0103): read-only refund lookup for the stuck-refund sweep.
    retrieveRefund: (input: RetrieveRefundInput) =>
      call(
        'retrieveRefund',
        undefined,
        () => {
          requireKey(input.idempotencyKey);
          requireRef(input.providerRef);
          if (input.refundRef !== undefined && input.refundRef !== null) {
            requireRef(input.refundRef);
          }
          requireCapability(caps, 'refund_full', adapter.id);
        },
        () => adapter.retrieveRefund(input),
      ),

    createSubscription: (input: CreateSubscriptionInput) =>
      call(
        'createSubscription',
        input.amount?.currency,
        () => {
          requireKey(input.idempotencyKey);
          assertMoney(input.amount);
          requireCapability(caps, 'recurring', adapter.id);
          requireCapability(caps, { currency: input.amount.currency }, adapter.id);
        },
        () => adapter.createSubscription(input),
      ),

    cancelSubscription: (input: CancelSubscriptionInput) =>
      call(
        'cancelSubscription',
        undefined,
        () => {
          requireKey(input.idempotencyKey);
          requireRef(input.providerRef);
          requireCapability(caps, 'recurring', adapter.id);
        },
        () => adapter.cancelSubscription(input),
      ),

    getSubscription: (input: GetSubscriptionInput) =>
      call(
        'getSubscription',
        undefined,
        () => {
          requireRef(input.providerRef);
          requireCapability(caps, 'recurring', adapter.id);
        },
        () => adapter.getSubscription(input),
      ),

    createPortalSession: (input: CreatePortalSessionInput) =>
      call(
        'createPortalSession',
        undefined,
        () => {
          requireKey(input.idempotencyKey);
          requireRef(input.customerRef);
          requireCapability(caps, 'customer_portal', adapter.id);
        },
        () => adapter.createPortalSession(input),
      ),

    // Never throws: a disabled or webhook-less adapter is simply `unsupported`.
    verifyWebhook: (request: WebhookRequest) =>
      adapter.enabled && supports(caps, 'webhooks')
        ? adapter.verifyWebhook(request)
        : { ok: false as const, reason: 'unsupported' as const },
    parseWebhook: (request: WebhookRequest) =>
      call(
        'parseWebhook',
        undefined,
        () => requireCapability(caps, 'webhooks', adapter.id),
        () => adapter.parseWebhook(request),
      ),
  };
  return Object.freeze(gateway);
}
