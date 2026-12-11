// Public surface of the administrative identity module (backlog P10-01, ADR-0083; MFA P10-03,
// ADR-0084; owner bootstrap and enrolment P10-02, ADR-0085; RBAC and step-up P10-04, ADR-0086;
// audit log P10-05, ADR-0087).
export { AdminModule } from './admin.module.js';
export { AdminController } from './admin-controller.decorator.js';
export { ADMIN_LOGIN_THROTTLE, AdminAuthService } from './admin-auth.service.js';
export { AdminRequestAuthenticator } from './admin-authenticator.js';
export {
  ADMIN_CSRF_TOKEN_LENGTH,
  adminCsrfTokenFor,
  adminCsrfTokenMatches,
  readAdminSessionCookie,
} from './admin-session-cookie.js';
export {
  ADMIN_ENDED_SESSION_RETENTION_MS,
  ADMIN_MFA_PENDING_LIFETIME_MS,
  ADMIN_SESSION_COOKIE_NAME,
  ADMIN_SESSION_MAX_LIFETIME_MS,
  adminSessionHardEnd,
  adminSessionPolicyFrom,
  adminTouchIntervalMs,
  evaluateAdminSession,
  type AdminSessionPolicy,
  type AdminSessionRow,
  type AdminSessionVerdict,
} from './admin-session.policy.js';
export {
  ADMIN_SESSION_POLICY,
  AdminSessionService,
  type ActiveAdminSession,
} from './admin-session.service.js';
export {
  ADMIN_MFA_THROTTLE,
  AdminMfaInvalidCodeError,
  AdminMfaService,
  type AdminMfaMethod,
  type AdminMfaStatus,
} from './admin-mfa.service.js';
export {
  AdminEnrolmentInvalidTokenError,
  AdminEnrolmentService,
} from './admin-enrolment.service.js';
export {
  ADMIN_AUDIT_ACTIONS,
  REDACTED,
  ipNetworkPrefix,
  isSecretKey,
  looksLikeSecret,
  recordAdminAudit,
  redactAuditPayload,
  type AdminAuditAction,
  type AdminAuditActor,
  type AdminAuditEventInput,
  type AdminAuditPayload,
} from './admin-audit.js';
export { AdminAuditService } from './admin-audit.service.js';
export {
  ADMIN_ROLES,
  ADMIN_ROLE_PERMISSIONS,
  ADMIN_ROLE_RANK,
  isStepUpFresh,
  managementRefusal,
  permissionsOf,
  roleHasPermission,
  stepUpFreshUntil,
  type AdminRoleName,
} from './admin-rbac.js';
export { AdminManagementService, type AdminSummary } from './admin-management.service.js';
export { adminRouteDeclarationProblems } from './admin-route-declarations.js';
