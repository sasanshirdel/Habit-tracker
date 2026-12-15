import { SECURITY_SIGNAL_TYPES, type SecuritySignalType } from '../../common/index.js';
import type { AdminAuditAction } from './admin-audit.js';

/**
 * Security monitoring policy (backlog P10-13 part 1, ADR-0099) as pure data and functions,
 * unit-tested: which admin audit records count as security events, the event type catalogue and
 * the threshold flags the admin security view shows.
 *
 * Admin-side events are **not copied**: they are rows of the hash-chained admin audit log
 * (ADR-0087), and the view reads them from there by the mapping below (so every admin event links
 * to its audit record by id and `seq`). Customer-side events are the aggregated signals of
 * `security_signal_events` (`SECURITY_SIGNAL_TYPES`).
 */

/** Admin event type → the audit records it stands for. */
export const ADMIN_SECURITY_EVENT_SOURCES = {
  /** Wrong address / password, or an attempt while the admin address was locked. */
  admin_sign_in_failed: [{ action: 'admin.auth.sign_in', outcome: 'refused' }],
  /** Admin sign-in or MFA lockout started. */
  admin_lockout: [{ action: 'admin.auth.lockout' }, { action: 'admin.mfa.lockout' }],
  /** A refused TOTP / passkey / recovery code at sign-in, step-up or enrolment. */
  admin_mfa_failed: [
    { action: 'admin.mfa.verify', outcome: 'refused' },
    { action: 'admin.mfa.recovery_code_used', outcome: 'refused' },
    { action: 'admin.auth.step_up', outcome: 'refused' },
  ],
  /** A passkey signature counter that did not grow (possible cloned authenticator). */
  admin_passkey_clone_suspected: [{ action: 'admin.mfa.passkey_clone_suspected' }],
  /** A permission, undeclared-route or stale step-up refusal after MFA. */
  admin_access_denied: [{ action: 'admin.access.denied' }],
  /** An admin's role changed. */
  admin_role_changed: [{ action: 'admin.admins.role_changed', outcome: 'success' }],
  /** An admin identity disabled (its sessions revoked) or enabled again. */
  admin_disabled: [{ action: 'admin.admins.disabled', outcome: 'success' }],
  admin_enabled: [{ action: 'admin.admins.enabled', outcome: 'success' }],
  /** A refused admin-management write (escalation, last owner, state conflict). */
  admin_management_refused: [
    { action: 'admin.admins.invited', outcome: 'refused' },
    { action: 'admin.admins.invitation_reissued', outcome: 'refused' },
    { action: 'admin.admins.role_changed', outcome: 'refused' },
    { action: 'admin.admins.disabled', outcome: 'refused' },
    { action: 'admin.admins.enabled', outcome: 'refused' },
  ],
} as const satisfies Record<
  string,
  readonly { readonly action: AdminAuditAction; readonly outcome?: 'success' | 'refused' }[]
>;

export type AdminSecurityEventType = keyof typeof ADMIN_SECURITY_EVENT_SOURCES;

export const ADMIN_SECURITY_EVENT_TYPES = Object.keys(
  ADMIN_SECURITY_EVENT_SOURCES,
) as AdminSecurityEventType[];

/** Every type the security view shows: admin (from the audit log) then customer signals. */
export const SECURITY_EVENT_TYPES = [
  ...ADMIN_SECURITY_EVENT_TYPES,
  ...SECURITY_SIGNAL_TYPES,
] as unknown as [SecurityEventType, ...SecurityEventType[]];
export type SecurityEventType = AdminSecurityEventType | SecuritySignalType;

export function isAdminSecurityEventType(value: string): value is AdminSecurityEventType {
  return Object.hasOwn(ADMIN_SECURITY_EVENT_SOURCES, value);
}

/** Every audit action any admin security type reads (for the database filter). */
export const ADMIN_SECURITY_AUDIT_ACTIONS: readonly AdminAuditAction[] = [
  ...new Set(
    Object.values(ADMIN_SECURITY_EVENT_SOURCES).flatMap((sources) => sources.map((s) => s.action)),
  ),
];

/** The security type of an audit record, or `null` when it is not a security event. */
export function adminSecurityTypeOf(
  action: string,
  outcome: string,
): AdminSecurityEventType | null {
  for (const type of ADMIN_SECURITY_EVENT_TYPES) {
    const sources: readonly { action: string; outcome?: string }[] =
      ADMIN_SECURITY_EVENT_SOURCES[type];
    if (
      sources.some((s) => s.action === action && (s.outcome === undefined || s.outcome === outcome))
    )
      return type;
  }
  return null;
}

/** The (action, outcome?) pairs of the given admin types, for a Prisma `OR`. */
export function auditSourcesOf(
  types: readonly AdminSecurityEventType[],
): { action: AdminAuditAction; outcome?: 'success' | 'refused' }[] {
  return types.flatMap((type) =>
    ADMIN_SECURITY_EVENT_SOURCES[type].map(
      (s) =>
        ({ ...s }) as {
          action: AdminAuditAction;
          outcome?: 'success' | 'refused';
        },
    ),
  );
}

/** The window threshold flags are evaluated over. */
export const SECURITY_FLAG_WINDOW_MINUTES = 15;

/**
 * Threshold flags (ROADMAP decision #89 (4), interim): a flag is raised when a type reaches its
 * count within the last {@link SECURITY_FLAG_WINDOW_MINUTES} minutes. Shown in the admin security
 * view only — there is no external alerting channel yet (decision #89 (5)).
 */
export const SECURITY_THRESHOLDS: readonly {
  readonly type: SecurityEventType;
  readonly atLeast: number;
}[] = [
  { type: 'admin_sign_in_failed', atLeast: 10 },
  { type: 'admin_mfa_failed', atLeast: 5 },
  { type: 'admin_lockout', atLeast: 1 },
  { type: 'admin_passkey_clone_suspected', atLeast: 1 },
  { type: 'admin_access_denied', atLeast: 20 },
  { type: 'admin_management_refused', atLeast: 3 },
  { type: 'customer_sign_in_failed', atLeast: 100 },
  { type: 'customer_sign_in_lockout', atLeast: 10 },
  { type: 'customer_suspended_sign_in', atLeast: 10 },
  { type: 'rate_limited', atLeast: 300 },
];

export interface SecurityFlag {
  readonly type: SecurityEventType;
  readonly count: number;
  readonly threshold: number;
  readonly windowMinutes: number;
}

/** The raised flags for the counts of the flag window, in threshold order. */
export function securityFlags(counts: Readonly<Partial<Record<string, number>>>): SecurityFlag[] {
  return SECURITY_THRESHOLDS.flatMap(({ type, atLeast }) => {
    const count = counts[type] ?? 0;
    return count >= atLeast
      ? [{ type, count, threshold: atLeast, windowMinutes: SECURITY_FLAG_WINDOW_MINUTES }]
      : [];
  });
}

/** A zero count for every type (so the view always lists all of them). */
export function emptySecurityCounts(): Record<SecurityEventType, number> {
  return Object.fromEntries(SECURITY_EVENT_TYPES.map((t) => [t, 0])) as Record<
    SecurityEventType,
    number
  >;
}

/**
 * The identifier-like parts of an audit record's details the view shows (a reason code, a purpose,
 * a passkey id) — never anything else from the record's details.
 */
export function securityDetailOf(details: unknown): {
  reason: string | null;
  purpose: string | null;
} {
  const object =
    details !== null && typeof details === 'object' && !Array.isArray(details)
      ? (details as Record<string, unknown>)
      : {};
  const pick = (value: unknown) =>
    typeof value === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(value) ? value : null;
  return { reason: pick(object['reason']), purpose: pick(object['purpose']) };
}
