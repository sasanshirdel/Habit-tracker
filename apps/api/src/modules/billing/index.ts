/**
 * Public surface of the billing feature module (ADR-0006: other code imports only this file).
 *
 * P9-01 (ADR-0074): versioned plans, entitlements and prices; the user's plan assignment;
 * `EntitlementService` for later enforcement (P9-02). No payment provider.
 */
export { BillingDataExportContributor } from './billing-data-export.contributor.js';
export { BillingModule } from './billing.module.js';
export { EntitlementService } from './entitlement.service.js';
export { UserEntitlements, pickCurrentAssignment, resolveEntitlements } from './entitlements.js';
export { PLAN_CATALOG_SEED } from './plan-catalog.seed.js';
export {
  PlanCatalogError,
  PlanCatalogService,
  type DraftVersionInput,
} from './plan-catalog.service.js';
