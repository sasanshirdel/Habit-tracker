// Platform authentication surface (backlog P2-03, ADR-0019): route markers, the principal and
// owner-scoping helpers. The guard itself lives in the identity module.
export {
  AUTH_POLICY_METADATA,
  CurrentUser,
  Public,
  RequireVerifiedEmail,
  SESSION_RESOLVER,
  VERIFIED_EMAIL_METADATA,
  attachPrincipal,
  foundOr404,
  ownedBy,
  principalOf,
  requiresVerifiedEmail,
  routeAuthPolicy,
  type PublicOptions,
  type RequestPrincipal,
  type RouteAuthPolicy,
  type SessionResolver,
} from './auth.metadata.js';
export {
  SAFE_METHODS,
  checkRequestOrigin,
  isUnsafeMethod,
  type OriginRejection,
} from '../security/request-origin.js';
// Administrative identity domain (backlog P10-01, ADR-0083): admin route markers and principal.
export {
  ADMIN_ACCESS_METADATA,
  ADMIN_AUTHENTICATOR,
  ADMIN_PERMISSION_METADATA,
  ADMIN_STEP_UP_METADATA,
  AdminSelfService,
  RequireAdminPermission,
  RequireAdminStepUp,
  adminRouteRequirement,
  type AdminRouteRequirement,
  ADMIN_ROUTE_METADATA,
  AdminBeforeMfa,
  AdminPublic,
  AdminRouteMarker,
  CurrentAdmin,
  adminPrincipalOf,
  adminRouteAccess,
  attachAdminPrincipal,
  isAdminController,
  type AdminAccess,
  type AdminAuthenticator,
  type AdminPrincipal,
} from './admin.metadata.js';
// Admin permission catalogue (backlog P10-04, ADR-0086).
export {
  ADMIN_PERMISSIONS,
  ADMIN_PERMISSION_NAMES,
  isAdminPermissionName,
  type AdminPermissionName,
} from './admin-permissions.js';
