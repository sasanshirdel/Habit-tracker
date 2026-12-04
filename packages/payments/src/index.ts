/**
 * `@habit/payments` (backlog P9-04, ADR-0077): the server-only, provider-agnostic payment layer —
 * adapter interface, explicit capability model, registry, money type and conformance kit. No
 * vendor SDK and no network code: the only adapters are the disabled `none` (default) and the
 * in-memory `fake` (test/development only). Business code depends on `PaymentGateway` and these
 * types; never on an adapter class (architecture rule, ADR-0077 §7).
 */
export { PAYMENT_ERROR_CODES, PaymentError, isPaymentError } from './errors.js';
export type { PaymentErrorCode, PaymentErrorDetails, PaymentErrorOptions } from './errors.js';
export {
  addMoney,
  assertMoney,
  equalMoney,
  isPaymentCurrency,
  money,
  PAYMENT_CURRENCIES,
  sameCurrency,
  subtractMoney,
} from './money.js';
export type { Money, PaymentCurrency } from './money.js';
export {
  defineCapabilities,
  NO_CAPABILITIES,
  PAYMENT_CAPABILITIES,
  requireCapability,
  supports,
} from './capabilities.js';
export type {
  CapabilityQuery,
  PaymentCapability,
  PaymentCapabilityProfile,
} from './capabilities.js';
export { PAYMENT_PURPOSES, PAYMENT_STATUSES, PAYMENT_WEBHOOK_KINDS } from './types.js';
export type * from './types.js';
export { createPaymentGateway, IDEMPOTENCY_KEY_PATTERN } from './gateway.js';
export type { PaymentCallEvent, PaymentGatewayDeps } from './gateway.js';
export { lifecycleEventFor, PAYMENT_LIFECYCLE_EVENTS, paymentEventKey } from './lifecycle.js';
export type { PaymentLifecycleEvent, PaymentOutcome } from './lifecycle.js';
export { maskPanLike, REDACTED, redactPaymentPayload } from './redact.js';
export {
  createPaymentRegistry,
  PAYMENT_ADAPTERS,
  PAYMENT_PROVIDER_IDS,
  paymentsEnvSchema,
  paymentsEnvShape,
  PaymentsConfigError,
  resolvePaymentsConfig,
} from './config.js';
export type {
  PaymentAdapterFactory,
  PaymentProviderId,
  PaymentRegistry,
  PaymentsConfig,
  PaymentsEnv,
} from './config.js';
export { paymentAdapterConformance } from './conformance.js';
export {
  computeWebhookSignature,
  DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  MIN_WEBHOOK_SECRET_LENGTH,
  parseSignatureHeader,
  signWebhookPayload,
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_SCHEME,
} from './webhook-signature.js';
export type {
  ParsedSignatureHeader,
  SignWebhookInput,
  VerifyWebhookSignatureInput,
  WebhookSignatureFailure,
  WebhookSignatureResult,
} from './webhook-signature.js';
// The in-memory fake (test/development only; refused in production by `resolvePaymentsConfig`).
export {
  FAKE_PAYMENT_CAPABILITIES,
  FAKE_SIGNATURE_HEADER,
  FAKE_TEST_WEBHOOK_SECRET,
  FakePaymentAdapter,
} from './adapters/fake.js';
export type { FakeOutcome, FakePaymentAdapterOptions } from './adapters/fake.js';
export type { ConformanceCase, ConformanceHarness } from './conformance.js';
