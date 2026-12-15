/**
 * The security monitoring capture point (backlog P10-13 part 1, ADR-0099).
 *
 * Customer-side security signals that the admin audit log does not hold — failed customer sign-ins,
 * sign-in lockouts and attempts refused while locked, sign-in attempts on suspended accounts and
 * rate-limit trips on any route — are handed to the provider registered under
 * {@link SECURITY_SIGNAL_RECORDER}, when the app has one (the system module aggregates and stores
 * them; apps built without it record nothing). Admin-side security events (admin sign-in failures,
 * lockouts, MFA failures, passkey clone suspicion, role changes, disables, access denials) are not
 * signals: they are already rows of the hash-chained admin audit log, and the security view reads
 * them from there.
 *
 * A signal holds a type and an optional identifier-like `detail` (a rate-limit policy name) — never
 * an e-mail address, password, token, user id, message or URL. The store adds only the client's
 * network prefix (IPv4 /24, IPv6 /48) of the client address. The platform defines only the
 * contract; it never imports the module that stores it (ADR-0006, ADR-0016).
 */
export const SECURITY_SIGNAL_RECORDER = Symbol('SECURITY_SIGNAL_RECORDER');

/** Every signal type (must equal the `security_signal_events.type` CHECK). */
export const SECURITY_SIGNAL_TYPES = [
  /** Wrong e-mail / password on customer sign-in (whether or not the account exists). */
  'customer_sign_in_failed',
  /** The failure that started a customer sign-in lockout. */
  'customer_sign_in_lockout',
  /** A customer sign-in attempt refused because the address is locked (429 `login-account`). */
  'customer_sign_in_locked',
  /** Right password on an account an administrator suspended (no session opened). */
  'customer_suspended_sign_in',
  /** A request refused by the rate limiter (429); `detail` names the exceeded policy class(es). */
  'rate_limited',
] as const;
export type SecuritySignalType = (typeof SECURITY_SIGNAL_TYPES)[number];

/** Identifier-like detail, e.g. `auth` or `default,auth` (same bound as the table CHECK). */
export const SECURITY_SIGNAL_DETAIL = /^[a-z0-9][a-z0-9_.,-]{0,63}$/;

export interface SecuritySignal {
  readonly type: SecuritySignalType;
  readonly detail?: string | null;
  /**
   * The client address as Express resolved it (`trust proxy`). Held in memory only: the store
   * reduces it to its network prefix before anything is counted or written. When absent, the
   * request context's client (admin requests) is used.
   */
  readonly ip?: string | null;
}

/** Stores security signals. Must never throw and never delay the request. */
export interface SecuritySignalRecorder {
  record(signal: SecuritySignal): void;
}

/** Whether `value` names a signal type. */
export function isSecuritySignalType(value: unknown): value is SecuritySignalType {
  return typeof value === 'string' && (SECURITY_SIGNAL_TYPES as readonly string[]).includes(value);
}

/** The detail when it is identifier-like, otherwise `null` (never stores free text). */
export function signalDetailOf(detail: string | null | undefined): string | null {
  return typeof detail === 'string' && SECURITY_SIGNAL_DETAIL.test(detail) ? detail : null;
}
