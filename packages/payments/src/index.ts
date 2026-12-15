/**
 * `@habit/payments` (backlog P9-04, ADR-0077): the server-only, provider-agnostic payment layer —
 * adapter interface, explicit capability model, registry, money type and conformance kit. No
 * vendor SDK: the adapters are the disabled `none` (default), the in-memory `fake`
 * (test/development only) and, since P9-05 (ADR-0079), `zarinpal` (REST v4 over the built-in
 * `fetch`; sandbox by default, production only with the owner's approval flag). Business code depends on `PaymentGateway` and these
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
export {
  PAYMENT_PURPOSES,
  PAYMENT_STATUSES,
  PAYMENT_WEBHOOK_KINDS,
  PROVIDER_REFUND_STATUSES,
  REFUND_REASONS,
} from './types.js';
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
  StripeSettings,
  ZarinpalSettings,
} from './config.js';
// Zarinpal (P9-05, ADR-0079): constants and the error-code reader; the adapter class stays
// internal like every adapter. The sandbox mock is a `fetch` stand-in for tests only.
export {
  replyCode as zarinpalReplyCode,
  ZARINPAL_AUTHORITY_PATTERN,
  ZARINPAL_CAPABILITIES,
  ZARINPAL_HOSTS,
  ZARINPAL_MAX_AMOUNT_RIALS,
  ZARINPAL_PATHS,
} from './adapters/zarinpal.js';
export type { ZarinpalMode, ZarinpalWireCurrency } from './adapters/zarinpal.js';
export { createZarinpalSandboxMock } from './adapters/zarinpal-sandbox-mock.js';
export type {
  ZarinpalMockCall,
  ZarinpalMockFault,
  ZarinpalMockOutcome,
  ZarinpalMockPayment,
  ZarinpalMockStatus,
  ZarinpalSandboxMock,
} from './adapters/zarinpal-sandbox-mock.js';
// Stripe (P9-06, ADR-0080): constants and the pure event mapper; the adapter class stays internal
// like every adapter. The test mock is a `fetch` stand-in (plus a Stripe-like event signer) for
// tests only.
export {
  formEncode as stripeFormEncode,
  parseStripeEvent,
  STRIPE_API_BASE,
  STRIPE_API_VERSION,
  STRIPE_CAPABILITIES,
  STRIPE_PRICE_ID_PATTERN,
  STRIPE_SECRET_KEY_PATTERN,
  STRIPE_SESSION_ID_PATTERN,
  STRIPE_SIGNATURE_HEADER,
  STRIPE_WEBHOOK_SECRET_PATTERN,
} from './adapters/stripe.js';
export type { ParsedStripeEvent, StripeMode, StripePrices } from './adapters/stripe.js';
export { createStripeTestMock, parseStripeForm } from './adapters/stripe-test-mock.js';
export type {
  StripeMockCall,
  StripeMockEventOptions,
  StripeMockFault,
  StripeMockOutcome,
  StripeMockOptions,
  StripeTestMock,
} from './adapters/stripe-test-mock.js';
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
// The fake's signature header name (so tests can sign like it); the adapter class stays internal
// (ADR-0077 §7: business code depends on `PaymentGateway` only).
export { FAKE_SIGNATURE_HEADER } from './adapters/fake.js';
