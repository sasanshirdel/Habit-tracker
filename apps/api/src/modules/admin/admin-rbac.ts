import {
  ADMIN_PERMISSIONS,
  ADMIN_PERMISSION_NAMES,
  type AdminPermissionName,
} from '../../common/auth/index.js';
import type { AdminRole } from '../../generated/prisma/client.js';

/**
 * Admin role → permission matrix and role hierarchy (backlog P10-04, ADR-0086, PRD §4.3) as pure
 * data and functions, unit-tested against a hand-written expected matrix.
 *
 * - **Owner**: every permission — also every permission added to the catalogue later.
 * - **Super Admin**: every permission except the owner-only ones (`admins.roles.change`,
 *   `system.security.write`, and — interim, ROADMAP decision #92 — `payments.refund`). Not the default for staff (PRD §4.3).
 * - **Billing / Support / Content Admin, Read-Only Analyst**: only what their job needs (below).
 *
 * The rank orders roles for admin management (invite, role change, disable): an admin may act on
 * an identity and assign a role only **strictly below** their own rank; nobody can grant `owner`
 * over HTTP (Owner transfer is not built — ROADMAP decision #76).
 */

/** Every admin role, highest first (must equal the Prisma `AdminRole` enum — unit test). */
export const ADMIN_ROLES = [
  'owner',
  'super_admin',
  'billing_admin',
  'support_admin',
  'content_admin',
  'read_only_analyst',
] as const satisfies readonly AdminRole[];

export type AdminRoleName = (typeof ADMIN_ROLES)[number];

/** Role hierarchy for admin management. Equal ranks cannot manage each other. */
export const ADMIN_ROLE_RANK: Readonly<Record<AdminRoleName, number>> = {
  owner: 100,
  super_admin: 80,
  billing_admin: 50,
  support_admin: 50,
  content_admin: 50,
  read_only_analyst: 10,
};

const OWNER_ONLY = ADMIN_PERMISSION_NAMES.filter((p) => ADMIN_PERMISSIONS[p].ownerOnly);

const LIMITED_ROLES: Readonly<
  Record<Exclude<AdminRoleName, 'owner' | 'super_admin'>, readonly AdminPermissionName[]>
> = {
  billing_admin: [
    'dashboard.read',
    'users.read',
    'plans.read',
    'plans.write',
    'subscriptions.read',
    'subscriptions.adjust',
    'payments.read',
    'coupons.read',
    'coupons.write',
  ],
  support_admin: [
    'dashboard.read',
    'users.read',
    'users.suspend',
    'users.support_access',
    'subscriptions.read',
    'support.tickets.read',
    'support.tickets.reply',
    'content.read',
  ],
  content_admin: ['dashboard.read', 'content.read', 'content.write', 'content.publish'],
  read_only_analyst: ['dashboard.read', 'plans.read', 'coupons.read', 'ai.read', 'content.read'],
};

/** The permissions each role holds. */
export const ADMIN_ROLE_PERMISSIONS: Readonly<
  Record<AdminRoleName, ReadonlySet<AdminPermissionName>>
> = {
  owner: new Set(ADMIN_PERMISSION_NAMES),
  super_admin: new Set(ADMIN_PERMISSION_NAMES.filter((p) => !OWNER_ONLY.includes(p))),
  billing_admin: new Set(LIMITED_ROLES.billing_admin),
  support_admin: new Set(LIMITED_ROLES.support_admin),
  content_admin: new Set(LIMITED_ROLES.content_admin),
  read_only_analyst: new Set(LIMITED_ROLES.read_only_analyst),
};

export function isAdminRoleName(value: unknown): value is AdminRoleName {
  return typeof value === 'string' && (ADMIN_ROLES as readonly string[]).includes(value);
}

/** Whether `role` holds `permission`. An unknown role holds nothing (fail closed). */
export function roleHasPermission(role: unknown, permission: AdminPermissionName): boolean {
  return isAdminRoleName(role) && ADMIN_ROLE_PERMISSIONS[role].has(permission);
}

/** The permissions of a role, sorted (for the session read). */
export function permissionsOf(role: unknown): AdminPermissionName[] {
  return isAdminRoleName(role) ? [...ADMIN_ROLE_PERMISSIONS[role]].sort() : [];
}

/** Why an admin-management action is refused, or `null` when the hierarchy allows it. */
export type AdminManagementRefusal = 'role_escalation' | 'last_owner';

/**
 * The hierarchy rule of admin management: `actor` may change `target` (currently `targetRole`)
 * to `newRole` (or disable it: `newRole` = `null`) only when
 * - `newRole` is not `owner` (no Owner is granted over HTTP), and
 * - the target is an Owner and the actor is an Owner (then only the last-owner rule applies — see
 *   `activeOwnersAfter`), or the target's role **and** the new role rank strictly below the actor.
 * A new invitation is `targetRole` = `newRole`.
 */
export function managementRefusal(
  actorRole: AdminRoleName,
  targetRole: AdminRoleName,
  newRole: AdminRoleName | null,
): 'role_escalation' | null {
  if (newRole === 'owner') return 'role_escalation';
  const rank = ADMIN_ROLE_RANK[actorRole];
  if (targetRole === 'owner') return actorRole === 'owner' ? null : 'role_escalation';
  if (ADMIN_ROLE_RANK[targetRole] >= rank) return 'role_escalation';
  if (newRole !== null && ADMIN_ROLE_RANK[newRole] >= rank) return 'role_escalation';
  return null;
}

/**
 * When a session's last second-factor verification stops counting for step-up: the later of MFA
 * completion and the last step-up, plus the window. `null` when the session never verified.
 */
export function stepUpFreshUntil(
  session: { readonly mfaVerifiedAt: Date | null; readonly reauthenticatedAt: Date | null },
  maxAgeMs: number,
): Date | null {
  const times = [session.mfaVerifiedAt, session.reauthenticatedAt]
    .filter((d): d is Date => d !== null)
    .map((d) => d.getTime());
  if (times.length === 0) return null;
  return new Date(Math.max(...times) + maxAgeMs);
}

/** Whether a session's step-up is fresh at `now`. */
export function isStepUpFresh(
  session: { readonly mfaVerifiedAt: Date | null; readonly reauthenticatedAt: Date | null },
  maxAgeMs: number,
  now: Date,
): boolean {
  const until = stepUpFreshUntil(session, maxAgeMs);
  return until !== null && until.getTime() > now.getTime();
}
