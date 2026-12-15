import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller.js';
import { CheckoutController } from './checkout.controller.js';
import { CheckoutService } from './checkout.service.js';
import { BillingDataExportContributor } from './billing-data-export.contributor.js';
import { CouponService } from './coupon.service.js';
import { CouponsController } from './coupons.controller.js';
import { EntitlementService } from './entitlement.service.js';
import { EntitlementGuard } from './requires-entitlement.js';
import { LifecycleScanHandler, LifecycleScanService } from './lifecycle-scan.js';
import { PaymentCallbackController } from './payment-callback.controller.js';
import { PaymentCallbackService } from './payment-callback.service.js';
import { PaymentRefundService } from './payment-refunds.service.js';
import { PaymentWebhooksController } from './payment-webhooks.controller.js';
import { PaymentWebhookService } from './payment-webhooks.service.js';
import { PaymentsReconcileHandler, PaymentsReconcileService } from './payments-reconcile.js';
import { PAYMENT_REGISTRY, paymentProviders } from './payments.providers.js';
import { RefundsReconcileHandler, RefundsReconcileService } from './refunds-reconcile.js';
import { PlanCatalogService } from './plan-catalog.service.js';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service.js';

/**
 * Plans and entitlements (backlog P9-01, ADR-0074): the versioned plan catalog, the user's plan
 * assignment, `EntitlementService` and, since P9-02 (ADR-0075), its enforcement (`EntitlementGuard`), `GET /plans`,
 * `GET /account/plan` and the `billing` export section; since P9-03 (ADR-0076), the subscription
 * lifecycle (`SubscriptionLifecycleService`); since P9-04 (ADR-0077), the payment registry
 * (`PAYMENT_REGISTRY`, default `none`); since P9-07 (ADR-0078), signed payment webhooks
 * (`POST /billing/webhooks/:provider`, 404 while `none`); since P9-05 (ADR-0079), the Zarinpal
 * adapter (sandbox by default) and the provider return callback (`GET /billing/callback/:provider`,
 * 404 while `none`); since P9-09 (ADR-0081), coupons (`CouponService`, the server-side pricing
 * and reservation the checkout calls, and `POST /billing/coupons/validate`); since P9-08
 * (ADR-0082), checkout and the customer billing portal (`CheckoutService`, `/billing/checkout`,
 * `/billing/payments`, `/billing/subscription/cancel|resume`, `/billing/portal`); since P9-10
 * part 1 (ADR-0101), provider refunds (`PaymentRefundService`, no route yet).
 */
@Module({
  controllers: [
    BillingController,
    PaymentWebhooksController,
    PaymentCallbackController,
    CouponsController,
    CheckoutController,
  ],
  providers: [
    CheckoutService,
    CouponService,
    PaymentWebhookService,
    PaymentCallbackService,
    PaymentRefundService,
    PlanCatalogService,
    EntitlementService,
    EntitlementGuard,
    SubscriptionLifecycleService,
    BillingDataExportContributor,
    ...paymentProviders,
  ],
  exports: [
    CouponService,
    PaymentRefundService,
    PlanCatalogService,
    EntitlementService,
    EntitlementGuard,
    SubscriptionLifecycleService,
    PAYMENT_REGISTRY,
  ],
})
export class BillingModule {}

/**
 * The worker side of billing (P9-03, ADR-0076): the hourly lifecycle scan; since P9-07
 * (ADR-0078) the hourly payments reconciliation; since P9-10 part 2 (ADR-0103) the 15-minute
 * stuck-refund sweep. No routes.
 */
@Module({
  providers: [
    SubscriptionLifecycleService,
    LifecycleScanService,
    LifecycleScanHandler,
    ...paymentProviders,
    PaymentWebhookService,
    PaymentsReconcileService,
    PaymentsReconcileHandler,
    RefundsReconcileService,
    RefundsReconcileHandler,
  ],
  exports: [
    LifecycleScanHandler,
    LifecycleScanService,
    SubscriptionLifecycleService,
    PaymentsReconcileHandler,
    PaymentsReconcileService,
    RefundsReconcileHandler,
    RefundsReconcileService,
  ],
})
export class BillingJobsModule {}
