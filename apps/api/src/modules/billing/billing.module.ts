import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller.js';
import { BillingDataExportContributor } from './billing-data-export.contributor.js';
import { EntitlementService } from './entitlement.service.js';
import { EntitlementGuard } from './requires-entitlement.js';
import { LifecycleScanHandler, LifecycleScanService } from './lifecycle-scan.js';
import { PaymentWebhooksController } from './payment-webhooks.controller.js';
import { PaymentWebhookService } from './payment-webhooks.service.js';
import { PaymentsReconcileHandler, PaymentsReconcileService } from './payments-reconcile.js';
import { PAYMENT_REGISTRY, paymentProviders } from './payments.providers.js';
import { PlanCatalogService } from './plan-catalog.service.js';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service.js';

/**
 * Plans and entitlements (backlog P9-01, ADR-0074): the versioned plan catalog, the user's plan
 * assignment, `EntitlementService` and, since P9-02 (ADR-0075), its enforcement (`EntitlementGuard`), `GET /plans`,
 * `GET /account/plan` and the `billing` export section; since P9-03 (ADR-0076), the subscription
 * lifecycle (`SubscriptionLifecycleService`); since P9-04 (ADR-0077), the payment registry
 * (`PAYMENT_REGISTRY`, default `none`); since P9-07 (ADR-0078), signed payment webhooks
 * (`POST /billing/webhooks/:provider`, 404 while `none`). No real payment provider.
 */
@Module({
  controllers: [BillingController, PaymentWebhooksController],
  providers: [
    PaymentWebhookService,
    PlanCatalogService,
    EntitlementService,
    EntitlementGuard,
    SubscriptionLifecycleService,
    BillingDataExportContributor,
    ...paymentProviders,
  ],
  exports: [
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
 * (ADR-0078) the hourly payments reconciliation. No routes.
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
  ],
  exports: [
    LifecycleScanHandler,
    LifecycleScanService,
    SubscriptionLifecycleService,
    PaymentsReconcileHandler,
    PaymentsReconcileService,
  ],
})
export class BillingJobsModule {}
