/**
 * The admin **permission catalogue** (backlog P10-04, ADR-0086, PRD §4.3–4.5, SECURITY.md §3–4).
 *
 * Every admin route after MFA declares exactly one permission from this catalogue with
 * `@RequireAdminPermission()` — or `@AdminSelfService()` for a route about the signed-in admin's
 * own account — and the admin authenticator refuses a route that declares neither (deny by
 * default; the admin module also refuses to start with such a route). Which role holds which
 * permission is the role matrix of the admin module (`admin-rbac.ts`).
 *
 * `stepUp: true` marks a sensitive permission (PRD §4.5): the session must have verified a second
 * factor within the step-up window (`ADMIN_STEP_UP_MAX_AGE_MINUTES`, default 5) — at sign-in or
 * with `POST /api/v1/admin/auth/step-up` — or the route answers 403 `ADMIN_STEP_UP_REQUIRED`.
 * `ownerOnly: true` permissions are held by the Owner alone (owner-level actions).
 *
 * The catalogue already names the permissions of the later Phase 10 features (P10-05 audit,
 * P10-06 dashboard, P10-07 users and support access, P10-08 plans / subscriptions / payments /
 * coupons, P10-09 AI console, P10-10 content, P10-11 support tickets, P10-12 system) so their
 * routes only have to declare them; a permission no route declares grants nothing. Adding one is a
 * reviewed change of this file, the role matrix and its unit test.
 *
 * Lives in the platform (`common/`) so any module's admin controller can declare permissions
 * without importing the admin module (ADR-0006, ADR-0016).
 */
export const ADMIN_PERMISSIONS = {
  // Admin identities (P10-04).
  'admins.read': { stepUp: false, ownerOnly: false },
  'admins.invite': { stepUp: true, ownerOnly: false },
  'admins.disable': { stepUp: true, ownerOnly: false },
  'admins.roles.change': { stepUp: true, ownerOnly: true },
  // Audit log viewer (P10-05).
  'audit.read': { stepUp: false, ownerOnly: false },
  // Owner dashboard metrics (P10-06).
  'dashboard.read': { stepUp: false, ownerOnly: false },
  // Users and audited support access (P10-07).
  'users.read': { stepUp: false, ownerOnly: false },
  'users.suspend': { stepUp: true, ownerOnly: false },
  'users.support_access': { stepUp: true, ownerOnly: false },
  // See a customer's full e-mail address in the admin user views (P10-07 part 1, ADR-0094); without
  // it the address is masked. Owner / Super Admin only (ROADMAP decision #84).
  'users.email.read': { stepUp: false, ownerOnly: false },
  // Plans, subscriptions, payments, coupons (P10-08).
  'plans.read': { stepUp: false, ownerOnly: false },
  'plans.write': { stepUp: true, ownerOnly: false },
  'subscriptions.read': { stepUp: false, ownerOnly: false },
  'subscriptions.adjust': { stepUp: true, ownerOnly: false },
  'payments.read': { stepUp: false, ownerOnly: false },
  // Refunds (P9-10 part 2, ADR-0102). Interim Owner only (ROADMAP decision #92) until the owner
  // sets per-admin / high-value limits (#85 (1)); widening it is a reviewed change of this line.
  'payments.refund': { stepUp: true, ownerOnly: true },
  'payments.providers.write': { stepUp: true, ownerOnly: false },
  'coupons.read': { stepUp: false, ownerOnly: false },
  // Create / deactivate coupons over HTTP (P10-08 part 2, ADR-0095): a coupon changes what
  // customers pay, so it needs a fresh step-up like every other money-affecting write.
  'coupons.write': { stepUp: true, ownerOnly: false },
  // AI management console (P10-09).
  'ai.read': { stepUp: false, ownerOnly: false },
  'ai.config.write': { stepUp: true, ownerOnly: false },
  // Content (P10-10).
  'content.read': { stepUp: false, ownerOnly: false },
  'content.write': { stepUp: false, ownerOnly: false },
  'content.publish': { stepUp: false, ownerOnly: false },
  // Support tickets (P10-11).
  'support.tickets.read': { stepUp: false, ownerOnly: false },
  'support.tickets.reply': { stepUp: false, ownerOnly: false },
  // System management (P10-12).
  'system.read': { stepUp: false, ownerOnly: false },
  'system.flags.write': { stepUp: true, ownerOnly: false },
  'system.maintenance.write': { stepUp: true, ownerOnly: false },
  // Retry a failed background job (P10-12 part 2, ADR-0093).
  'system.jobs.write': { stepUp: true, ownerOnly: false },
  'system.security.write': { stepUp: true, ownerOnly: true },
  // Security monitoring view (P10-13 part 1, ADR-0099): read-only, Owner / Super Admin (not held
  // by any limited role; ROADMAP decision #89 (6)).
  'security.read': { stepUp: false, ownerOnly: false },
} as const satisfies Record<string, { stepUp: boolean; ownerOnly: boolean }>;

export type AdminPermissionName = keyof typeof ADMIN_PERMISSIONS;

/** Every permission of the catalogue, in declaration order. */
export const ADMIN_PERMISSION_NAMES = Object.keys(ADMIN_PERMISSIONS) as AdminPermissionName[];

/** Whether `value` names a permission of the catalogue. */
export function isAdminPermissionName(value: unknown): value is AdminPermissionName {
  return typeof value === 'string' && Object.hasOwn(ADMIN_PERMISSIONS, value);
}
