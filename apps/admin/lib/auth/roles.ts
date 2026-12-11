import { ADMIN_ROLES, type AdminRole } from '@/lib/api/types';

/** A role from the API as a message key (`roles.*`); an unknown role shows as `unknown`. */
export function roleKey(role: string): AdminRole | 'unknown' {
  return (ADMIN_ROLES as readonly string[]).includes(role) ? (role as AdminRole) : 'unknown';
}

/** Roles an invitation may offer: never `owner` (no route grants it, ADR-0086). */
export const INVITABLE_ROLES = ADMIN_ROLES.filter((role) => role !== 'owner');

/** An admin status from the API as a message key (`statuses.*`). */
export function statusKey(status: string): 'pending' | 'active' | 'disabled' | 'unknown' {
  return status === 'pending' || status === 'active' || status === 'disabled' ? status : 'unknown';
}
