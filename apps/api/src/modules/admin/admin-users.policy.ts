import type { AdminUserStatus } from './admin-users.schemas.js';

/**
 * Pure rules of admin user management (backlog P10-07 part 1, ADR-0094), unit-tested.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The exact match of a directory or billing lookup: an account id (lower-cased) or an e-mail
 * address (the column is citext, so the comparison is case-insensitive). Never a pattern.
 */
export function exactUserQuery(
  q: string,
): { kind: 'id'; id: string } | { kind: 'email'; email: string } {
  const value = q.trim();
  return UUID.test(value)
    ? { kind: 'id', id: value.toLowerCase() }
    : { kind: 'email', email: value };
}

function maskPart(part: string): string {
  const chars = Array.from(part);
  return chars.length === 0 ? '***' : `${chars[0]}***`;
}

/**
 * An e-mail address with only its first character, the first character of the domain name and
 * the top-level domain kept: `sasan@gmail.com` → `s***@g***.com`, `a@b` → `a***@b***`. Anything
 * without an `@` masks to `***`. Never reversible to the address.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 && dot < domain.length - 1 ? domain.slice(dot) : '';
  return `${maskPart(local)}@${maskPart(host)}${tld}`;
}

/** The status an admin sees. */
export function userStatusOf(user: { readonly suspendedAt: Date | null }): AdminUserStatus {
  return user.suspendedAt === null ? 'active' : 'suspended';
}

/** UTC calendar day `YYYY-MM-DD` of an instant, or null. */
export function utcDayOf(instant: Date | null | undefined): string | null {
  return instant ? instant.toISOString().slice(0, 10) : null;
}

/** Which write an admin asked for and the state it leads to. */
export type AdminUserStateChange = 'suspend' | 'restore';

/**
 * Whether a suspend / restore changes anything: suspending a suspended account or restoring an
 * active one is a no-op (idempotent — nothing written, nothing audited).
 */
export function stateChangeApplies(change: AdminUserStateChange, status: AdminUserStatus): boolean {
  return change === 'suspend' ? status === 'active' : status === 'suspended';
}
