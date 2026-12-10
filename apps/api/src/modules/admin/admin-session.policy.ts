/**
 * Admin session rules (backlog P10-01, ADR-0083) as pure functions, so the timeout logic is unit
 * tested without a database. `AdminSessionService` applies them to every request.
 *
 * An admin session ends at the **earliest** of:
 * - idle: `lastUsedAt + idle` (no request for `idle` — configurable, 5–60 min, default 15);
 * - absolute: `createdAt + absolute` (configurable, 30–720 min, default 8 h) and the
 *   `expiresAt` fixed at sign-in — lowering the setting shortens sessions that already exist,
 *   raising it never lengthens them;
 * - MFA pending: `createdAt + 5 min` while `mfaVerifiedAt` is null (a password-only session is
 *   only a step towards MFA, P10-03);
 * - revocation (sign-out, rotation) or an identity that is no longer `active`.
 */

/** Admin session cookie (ADR-0005): `__Host-` prefix — Secure, `Path=/`, no `Domain`. */
export const ADMIN_SESSION_COOKIE_NAME = '__Host-admin_session';

/** A session that has not completed MFA ends this long after sign-in (P10-03 completes it). */
export const ADMIN_MFA_PENDING_LIFETIME_MS = 5 * 60 * 1000;

/** Ended admin sessions are deleted this long after they ended (at the admin's next sign-in). */
export const ADMIN_ENDED_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Database ceiling (`admin_sessions_expires_at_check`): no admin session outlives 12 hours. */
export const ADMIN_SESSION_MAX_LIFETIME_MS = 12 * 60 * 60 * 1000;

export interface AdminSessionPolicy {
  readonly idleTimeoutMs: number;
  readonly absoluteLifetimeMs: number;
}

/** The policy from the validated environment (minutes → milliseconds). */
export function adminSessionPolicyFrom(env: {
  ADMIN_SESSION_IDLE_TIMEOUT_MINUTES: number;
  ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES: number;
}): AdminSessionPolicy {
  const policy = {
    idleTimeoutMs: env.ADMIN_SESSION_IDLE_TIMEOUT_MINUTES * 60_000,
    absoluteLifetimeMs: env.ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES * 60_000,
  };
  if (
    !(policy.idleTimeoutMs > 0) ||
    !(policy.absoluteLifetimeMs > 0) ||
    policy.idleTimeoutMs > policy.absoluteLifetimeMs ||
    policy.absoluteLifetimeMs > ADMIN_SESSION_MAX_LIFETIME_MS
  ) {
    throw new Error('Invalid admin session policy.');
  }
  return policy;
}

/**
 * How often `last_used_at` is written: at most once a minute, and at least four times per idle
 * window, so the idle timer never runs out on an admin who is active.
 */
export function adminTouchIntervalMs(policy: AdminSessionPolicy): number {
  return Math.min(60_000, Math.floor(policy.idleTimeoutMs / 4));
}

/** The stored columns the rules read. */
export interface AdminSessionRow {
  readonly createdAt: Date;
  readonly lastUsedAt: Date;
  readonly expiresAt: Date;
  readonly mfaVerifiedAt: Date | null;
  readonly revokedAt: Date | null;
  readonly identityStatus: 'pending' | 'active' | 'disabled';
}

export type AdminSessionEnd =
  'revoked' | 'identity-inactive' | 'absolute' | 'mfa-pending-expired' | 'idle';

export type AdminSessionVerdict =
  | {
      readonly active: true;
      /** When the session ends at the latest if it keeps being used (never extends). */
      readonly expiresAt: Date;
      /** When it ends if it is not used again (`lastUsedAt` + idle, capped by `expiresAt`). */
      readonly idleExpiresAt: Date;
    }
  | { readonly active: false; readonly reason: AdminSessionEnd };

/** The hard end of a session regardless of use (absolute and MFA-pending limits). */
export function adminSessionHardEnd(
  row: Pick<AdminSessionRow, 'createdAt' | 'expiresAt' | 'mfaVerifiedAt'>,
  policy: AdminSessionPolicy,
): { at: Date; reason: 'absolute' | 'mfa-pending-expired' } {
  const created = row.createdAt.getTime();
  const absolute = Math.min(row.expiresAt.getTime(), created + policy.absoluteLifetimeMs);
  if (row.mfaVerifiedAt === null) {
    const pending = created + ADMIN_MFA_PENDING_LIFETIME_MS;
    if (pending < absolute) return { at: new Date(pending), reason: 'mfa-pending-expired' };
  }
  return { at: new Date(absolute), reason: 'absolute' };
}

/** Whether a stored session still works at `now`, and until when. */
export function evaluateAdminSession(
  row: AdminSessionRow,
  policy: AdminSessionPolicy,
  now: Date,
): AdminSessionVerdict {
  if (row.revokedAt !== null) return { active: false, reason: 'revoked' };
  if (row.identityStatus !== 'active') return { active: false, reason: 'identity-inactive' };
  const t = now.getTime();
  const hard = adminSessionHardEnd(row, policy);
  if (hard.at.getTime() <= t) return { active: false, reason: hard.reason };
  const idleEnd = row.lastUsedAt.getTime() + policy.idleTimeoutMs;
  if (idleEnd <= t) return { active: false, reason: 'idle' };
  return {
    active: true,
    expiresAt: hard.at,
    idleExpiresAt: new Date(Math.min(idleEnd, hard.at.getTime())),
  };
}

/**
 * The idle deadline after this request (the request itself counts as use): what the session read
 * reports and what the cookie's `Max-Age` never needs to exceed.
 */
export function idleDeadlineAfterUse(hardEnd: Date, policy: AdminSessionPolicy, now: Date): Date {
  return new Date(Math.min(now.getTime() + policy.idleTimeoutMs, hardEnd.getTime()));
}
