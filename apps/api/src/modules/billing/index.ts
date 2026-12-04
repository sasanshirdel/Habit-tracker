/**
 * Public surface of the billing feature module (ADR-0006: other code imports only this file).
 *
 * P9-01 (ADR-0074): versioned plans, entitlements and prices; the user's plan assignment;
 * `EntitlementService`. P9-02 (ADR-0075): enforcement — `@RequiresEntitlement(key)` for feature
 * flags, `enforceActiveLimitIn` for count limits on create paths. No payment provider.
 */
export { BillingDataExportContributor } from './billing-data-export.contributor.js';
export { BillingModule } from './billing.module.js';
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
