/**
 * Public surface of the billing feature module (ADR-0006: other code imports only this file).
 *
 * P9-01 (ADR-0074): versioned plans, entitlements and prices; the user's plan assignment;
 * `EntitlementService`. P9-02 (ADR-0075): enforcement — `@RequiresEntitlement(key)` for feature
 * flags, `enforceActiveLimitIn` for count limits on create paths. P9-03 (ADR-0076): the subscription
 * lifecycle state machine, `SubscriptionLifecycleService` and the hourly lifecycle scan. P9-04
 * (ADR-0077): the payment registry (`PAYMENT_REGISTRY`) over `@habit/payments`. P9-07 (ADR-0078):
 * signed webhooks, the `payments` / `payment_webhook_events` tables and the hourly reconciliation.
 * P9-09 (ADR-0081): coupons — pricing, reservation keyed by the payment's idempotency key,
 * redemption on settlement, admin functions with an audit log (used by the `coupons` CLI).
 */
export { BillingDataExportContributor } from './billing-data-export.contributor.js';
export { BillingJobsModule, BillingModule } from './billing.module.js';
export {
  PaymentWebhookService,
  WEBHOOK_RETRY_POLICY,
  WebhookRejected,
  webhookRetryDelayMs,
  type WebhookReceiveOutcome,
} from './payment-webhooks.service.js';
export {
  PAYMENTS_RECONCILE_JOB,
  PAYMENTS_RECONCILE_SCHEDULE,
  PaymentsReconcileHandler,
  PaymentsReconcileService,
  RECONCILE_POLICY,
  paymentCheckDelayMs,
  type ReconcileCounts,
} from './payments-reconcile.js';
export {
  REFUND_RECONCILE_LOCK_NAME,
  REFUND_RECONCILE_POLICY,
  REFUND_REVIEW_REASONS,
  REFUNDS_RECONCILE_JOB,
  REFUNDS_RECONCILE_SCHEDULE,
  RefundsReconcileHandler,
  RefundsReconcileService,
  type RefundReconcileCounts,
  type RefundReviewReason,
} from './refunds-reconcile.js';
export {
  PAYMENT_REGISTRY,
  lifecycleInputForPayment,
  paymentsConfigFromEnv,
} from './payments.providers.js';
export {
  BILLING_SCHEDULES,
  LIFECYCLE_SCAN_JOB,
  LIFECYCLE_SCAN_POLICY,
  LIFECYCLE_SCAN_SCHEDULE,
  LifecycleScanHandler,
  LifecycleScanService,
  type LifecycleScanCounts,
} from './lifecycle-scan.js';
export {
  CREATING_EVENTS,
  SUBSCRIPTION_TRANSITIONS,
  SubscriptionTransitionError,
  TERMINAL_STATES,
  canTransition,
  graceCutoff,
  nextStatus,
  type LifecycleState,
  type TransitionContext,
} from './subscription-lifecycle.js';
export {
  SubscriptionLifecycleService,
  type LifecycleEventInput,
  type LifecycleEventResult,
} from './subscription-lifecycle.service.js';
export {
  EntitlementService,
  enforceActiveLimitIn,
  resolveUserEntitlements,
} from './entitlement.service.js';
export {
  ENTITLEMENT_COUNTERS,
  checkFeature,
  checkLimit,
  entitlementLimitError,
  entitlementRequiredError,
  lockEntitlement,
  type CountedEntitlementKey,
} from './entitlement-enforcement.js';
export {
  EntitlementGuard,
  REQUIRED_ENTITLEMENT_METADATA,
  RequiresEntitlement,
} from './requires-entitlement.js';
export { entitlementForbiddenErrorSchema } from './billing.schemas.js';
export { UserEntitlements, pickCurrentAssignment, resolveEntitlements } from './entitlements.js';
export { PLAN_CATALOG_SEED } from './plan-catalog.seed.js';
export {
  PlanCatalogError,
  PlanCatalogService,
  type DraftVersionInput,
} from './plan-catalog.service.js';
export {
  PaymentCallbackService,
  outcomeOf,
  type PaymentReturnOutcome,
} from './payment-callback.service.js';
export {
  COUPON_POLICY,
  CouponService,
  attachCouponPaymentIn,
  couponInvalidError,
  mapCouponDatabaseError,
  offeredPriceIn,
  releaseCouponReservationIn,
  releaseExpiredCouponReservations,
  reserveCouponIn,
  settleCouponForPaymentIn,
  type CouponReservation,
  type CouponReserveInput,
  type CouponTarget,
} from './coupon.service.js';
export { couponApplies, priceWithCoupon, withinValidity } from './coupon-pricing.js';
export {
  CouponAdminError,
  createCoupon,
  deactivateCoupon,
  deactivateCouponIn,
  insertCouponIn,
  listCoupons,
  parseCouponTerms,
  type CouponCreateInput,
  type CouponListing,
  type CouponTerms,
} from './coupon-admin.js';
export {
  gatewayOpen,
  gatewaySwitchesIn,
  switchAllows,
  type GatewaySwitches,
} from './payment-gateway-switches.js';
export { CHECKOUT_POLICY, CheckoutService, toPaymentView } from './checkout.service.js';
export {
  addInterval,
  decideCheckout,
  type CheckoutContext,
  type CheckoutDecision,
} from './checkout-policy.js';
// P9-10 part 1 (ADR-0101): refunds through the provider layer; the admin action (part 2,
// ADR-0102) calls `requestRefund` with audit hooks.
export {
  isRefundTransition,
  PaymentRefundService,
  REFUND_HOLDING_STATUSES,
  REFUND_REFUSAL_REASONS,
  REFUND_STATUSES,
  RefundProviderUnavailable,
  RefundRefused,
  refundIdempotencyKey,
  toRefundView,
} from './payment-refunds.service.js';
export type {
  RefundHooks,
  RefundRefusalReason,
  RefundRequest,
  RefundResultView,
  RefundStatus,
  RefundView,
} from './payment-refunds.service.js';
