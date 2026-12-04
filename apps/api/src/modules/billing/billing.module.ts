import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller.js';
import { BillingDataExportContributor } from './billing-data-export.contributor.js';
import { EntitlementService } from './entitlement.service.js';
import { EntitlementGuard } from './requires-entitlement.js';
import { LifecycleScanHandler, LifecycleScanService } from './lifecycle-scan.js';
import { PlanCatalogService } from './plan-catalog.service.js';
import { SubscriptionLifecycleService } from './subscription-lifecycle.service.js';

/**
 * Plans and entitlements (backlog P9-01, ADR-0074): the versioned plan catalog, the user's plan
 * assignment, `EntitlementService` and, since P9-02 (ADR-0075), its enforcement (`EntitlementGuard`), `GET /plans`,
 * `GET /account/plan` and the `billing` export section; since P9-03 (ADR-0076), the subscription
 * lifecycle (`SubscriptionLifecycleService`). No payment provider.
 */
@Module({
  controllers: [BillingController],
  providers: [
    PlanCatalogService,
    EntitlementService,
    EntitlementGuard,
    SubscriptionLifecycleService,
    BillingDataExportContributor,
  ],
  exports: [PlanCatalogService, EntitlementService, EntitlementGuard, SubscriptionLifecycleService],
})
export class BillingModule {}

/**
 * The worker side of billing (P9-03, ADR-0076): the hourly lifecycle scan. No routes.
 */
@Module({
  providers: [SubscriptionLifecycleService, LifecycleScanService, LifecycleScanHandler],
  exports: [LifecycleScanHandler, LifecycleScanService, SubscriptionLifecycleService],
})
export class BillingJobsModule {}
