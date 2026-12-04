import { Module } from '@nestjs/common';
import { BillingController } from './billing.controller.js';
import { BillingDataExportContributor } from './billing-data-export.contributor.js';
import { EntitlementService } from './entitlement.service.js';
import { EntitlementGuard } from './requires-entitlement.js';
import { PlanCatalogService } from './plan-catalog.service.js';

/**
 * Plans and entitlements (backlog P9-01, ADR-0074): the versioned plan catalog, the user's plan
 * assignment, `EntitlementService` and, since P9-02 (ADR-0075), its enforcement (`EntitlementGuard`), `GET /plans`,
 * `GET /account/plan` and the `billing` export section. No payment provider.
 */
@Module({
  controllers: [BillingController],
  providers: [
    PlanCatalogService,
    EntitlementService,
    EntitlementGuard,
    BillingDataExportContributor,
  ],
  exports: [PlanCatalogService, EntitlementService, EntitlementGuard],
})
export class BillingModule {}
