import { isIPv4, isIPv6 } from 'node:net';
import { currentRequestContext } from '../../common/request/request-context.js';
import type { Prisma, PrismaClient } from '../../generated/prisma/client.js';

/**
 * The admin audit log's single write path (backlog P10-02, ADR-0085; extended by P10-05,
 * ADR-0087). `AdminAuditService` is the Nest entry point every admin controller and service uses;
 * the operator CLI (owner bootstrap), which runs outside Nest, calls {@link recordAdminAudit}
 * directly — the same function the service delegates to.
 *
 * - Rows are never updated or deleted (database trigger); a BEFORE INSERT trigger chains each row
 *   to the previous one (SHA-256 hash chain, `admin_audit_events_chain_break()` verifies it).
 * - **Request context** (P10-05) comes from the request context: request id, the client address
 *   minimised to its network prefix (IPv4 /24, IPv6 /48 — never the full address) and the
 *   `User-Agent` clipped to 256 characters.
 * - **Redaction guard**: `details`, `before` and `after` pass through {@link redactAuditPayload}
 *   — any key that names a secret (password, token, code, secret, hash, key, cookie, …) and any
 *   value that looks like a credential (long opaque strings, PHC hashes, 6–8 digit codes,
 *   recovery-code shapes) is replaced by `[REDACTED]`, strings are clipped, nesting is bounded.
 *   Callers still never pass secrets; the guard is the second line.
 * - Identities are named by id only (never an email address).
 */

/** Every action the admin audit log records (the viewer's `action` filter takes these). */
export const ADMIN_AUDIT_ACTIONS = [
  // Owner bootstrap and enrolment (P10-02).
  'admin.owner.bootstrap',
  'admin.owner.enrolment_reissued',
  'admin.enrolment.started',
  'admin.enrolment.completed',
  // Sign-in, sign-out, lockout, step-up (P10-01, P10-04; audited since P10-05).
  'admin.auth.sign_in',
  'admin.auth.sign_out',
  'admin.auth.lockout',
  'admin.auth.step_up',
  // MFA (P10-03; audited since P10-05).
  'admin.mfa.totp_enrolment_started',
  'admin.mfa.totp_enrolled',
  'admin.mfa.verify',
  'admin.mfa.recovery_code_used',
  'admin.mfa.lockout',
  'admin.mfa.recovery_codes_regenerated',
  'admin.mfa.totp_removed',
  // Passkeys (P10-03 follow-up, ADR-0088).
  'admin.mfa.passkey_registration_started',
  'admin.mfa.passkey_registered',
  'admin.mfa.passkey_clone_suspected',
  'admin.mfa.passkey_removed',
  // Admin management (P10-04).
  'admin.admins.invited',
  'admin.admins.invitation_reissued',
  'admin.admins.role_changed',
  'admin.admins.disabled',
  'admin.admins.enabled',
  // System management (P10-12, ADR-0091): module switches and maintenance mode.
  'admin.system.module_changed',
  'admin.system.maintenance_changed',
  // System management part 2 (ADR-0093): retry of a failed background job.
  'admin.system.job_retried',
  // Billing administration (P10-08 part 1, ADR-0092): gateway switches, manual plan changes.
  'admin.billing.gateway_changed',
  'admin.billing.plan_granted',
  'admin.billing.plan_revoked',
  // Billing administration part 2 (ADR-0095): reads of customer billing records (payment and
  // subscription lists, the operations views) are audited like P10-07's user reads; coupon
  // create / deactivate; plan draft versions created / discarded / published.
  'admin.billing.records_viewed',
  'admin.billing.coupon_created',
  'admin.billing.coupon_deactivated',
  'admin.billing.plan_draft_created',
  'admin.billing.plan_draft_discarded',
  'admin.billing.plan_version_published',
  // User management (P10-07 part 1, ADR-0094): directory searches and profile reads are audited
  // (reads of customer records, unlike the audit viewer); suspend / restore / forced sign-out.
  'admin.users.searched',
  'admin.users.viewed',
  'admin.users.suspended',
  'admin.users.restored',
  'admin.users.signed_out',
  // AI management console (P10-09 part 1, ADR-0096): runtime AI settings changed, a prompt
  // version activated, one account's AI usage counts viewed (audited like other customer reads).
  'admin.ai.config_changed',
  'admin.ai.prompt_activated',
  'admin.ai.user_usage_viewed',
  // Help content (P10-10 part 1, ADR-0097): entries created, drafts saved / discarded, versions
  // published, rolled back to, unpublished.
  'admin.content.entry_created',
  'admin.content.draft_saved',
  'admin.content.draft_discarded',
  'admin.content.published',
  'admin.content.rolled_back',
  'admin.content.unpublished',
  // Support tickets (P10-11 part 1, ADR-0098): queue and thread reads are audited (customer
  // data); replies, status changes and (un)assignment.
  'admin.support.tickets_listed',
  'admin.support.ticket_viewed',
  'admin.support.replied',
  'admin.support.status_changed',
  'admin.support.assigned',
  // Authorization refusals after MFA: missing permission, undeclared route, stale step-up.
  'admin.access.denied',
] as const;

export type AdminAuditAction = (typeof ADMIN_AUDIT_ACTIONS)[number];

export function isAdminAuditAction(value: unknown): value is AdminAuditAction {
  return typeof value === 'string' && (ADMIN_AUDIT_ACTIONS as readonly string[]).includes(value);
}

export type AdminAuditActor =
  | { readonly type: 'operator'; readonly label: string; readonly host: string | null }
  | { readonly type: 'admin'; readonly adminId: string; readonly sessionId?: string | null }
  | { readonly type: 'anonymous' }
  | { readonly type: 'system' };

export type AdminAuditScalar = string | number | boolean | null;
export type AdminAuditPayload = Readonly<Record<string, AdminAuditScalar>>;

export interface AdminAuditEventInput {
  readonly action: AdminAuditAction;
  readonly outcome: 'success' | 'refused';
  readonly actor: AdminAuditActor;
  /** An admin identity the action is about (sets `target_type` `admin_identity` too). */
  readonly targetAdminId?: string | null;
  /** Any other target (later Phase 10 features: users, plans, …). */
  readonly target?: { readonly type: string; readonly id: string } | null;
  /** Non-secret context (reason codes, lifetimes, process id). Redacted on write. */
  readonly details?: AdminAuditPayload;
  /** State before / after a change (e.g. `{ role: 'support_admin' }`). Redacted on write. */
  readonly before?: AdminAuditPayload | null;
  readonly after?: AdminAuditPayload | null;
}

type AuditWriter = Pick<PrismaClient, 'adminAuditEvent'> | Prisma.TransactionClient;

export const REDACTED = '[REDACTED]';
const MAX_STRING = 200;
const MAX_KEYS = 32;
const MAX_USER_AGENT = 256;

/** Words that make a key secret-bearing, matched on the key's camelCase / snake_case words. */
const SECRET_WORDS = new Set([
  'password',
  'passwd',
  'passphrase',
  'pw',
  'secret',
  'token',
  'tokens',
  'code',
  'codes',
  'otp',
  'totp',
  'hash',
  'key',
  'apikey',
  'cookie',
  'csrf',
  'authorization',
  'credential',
  'credentials',
  'ciphertext',
  'seed',
  'pin',
  'otpauth',
]);

/** Keys that contain a secret word but are known not to carry one. */
const SAFE_KEYS = new Set([
  'reason',
  'method',
  'factor',
  // AI token-count limits (P10-09, ADR-0096): numbers of tokens, not credentials.
  'dailyTokens',
  'monthlyTokens',
]);

function keyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w !== '');
}

/** Whether a key names something that must never be stored. */
export function isSecretKey(key: string): boolean {
  if (SAFE_KEYS.has(key)) return false;
  return keyWords(key).some((word) => SECRET_WORDS.has(word));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a string value looks like a credential, whatever its key. */
export function looksLikeSecret(value: string): boolean {
  const v = value.trim();
  if (UUID.test(v)) return false; // ids are fine
  if (/^\/[a-z0-9_:./-]*$/.test(v)) return false; // lower-case route paths
  if (/^\$(argon2|2[aby]|scrypt|pbkdf2)/i.test(v)) return true; // password hashes
  if (/^\d{6,8}$/.test(v)) return true; // one-time codes
  if (/^[a-z2-7]{4,5}(-[a-z2-7]{4,5}){2,}$/i.test(v)) return true; // recovery-code shapes
  if (/^otpauth:/i.test(v)) return true;
  if (/^(bearer|basic)\s/i.test(v)) return true;
  // Long opaque strings (tokens, base32 / base64 / hex secrets) without spaces.
  if (/^[A-Za-z0-9_\-+/=.]{24,}$/.test(v) && !/^[a-z]+(\.[a-z_]+)+$/.test(v)) return true;
  return false;
}

function clip(value: string, max: number): string {
  // Drop control characters (log / terminal injection), then cut by code points.
  const chars = Array.from(value.replace(/\p{Cc}/gu, ' ').trim());
  return chars.length > max ? chars.slice(0, max).join('') : chars.join('');
}

/**
 * The redaction guard: a flat object of scalars with every secret-looking key or value replaced
 * by `[REDACTED]`, strings clipped, non-finite numbers and nested values dropped to `null`, at most
 * 32 keys. Applied to `details`, `before` and `after` on every write.
 */
export function redactAuditPayload(payload: unknown): Record<string, AdminAuditScalar> {
  const out: Record<string, AdminAuditScalar> = {};
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return out;
  for (const [rawKey, value] of Object.entries(payload as Record<string, unknown>).slice(
    0,
    MAX_KEYS,
  )) {
    const key = clip(rawKey, 64);
    if (key === '') continue;
    if (isSecretKey(key)) {
      out[key] = REDACTED;
    } else if (typeof value === 'string') {
      out[key] = looksLikeSecret(value) ? REDACTED : clip(value, MAX_STRING);
    } else if (typeof value === 'number') {
      out[key] = Number.isFinite(value) ? value : null;
    } else if (typeof value === 'boolean' || value === null) {
      out[key] = value;
    } else if (typeof value === 'bigint') {
      out[key] = value.toString();
    } else {
      out[key] = null; // nested objects, arrays, functions: never stored
    }
  }
  return out;
}

/**
 * The network of a client address: IPv4 → `a.b.c.0/24`, IPv6 → its first 48 bits `x:y:z::/48`
 * (IPv4-mapped IPv6 is treated as IPv4). Anything else → `null`.
 */
export function ipNetworkPrefix(ip: string | null | undefined): string | null {
  if (typeof ip !== 'string') return null;
  let address = ip.trim();
  if (address.toLowerCase().startsWith('::ffff:') && isIPv4(address.slice(7))) {
    address = address.slice(7);
  }
  const zone = address.indexOf('%');
  if (zone >= 0) address = address.slice(0, zone);
  if (isIPv4(address)) {
    const [a, b, c] = address.split('.');
    return `${a}.${b}.${c}.0/24`;
  }
  if (isIPv6(address)) {
    const groups = expandIPv6(address);
    if (!groups) return null;
    const head = groups.slice(0, 3).map((g) => parseInt(g, 16).toString(16));
    return `${head.join(':')}::/48`;
  }
  return null;
}

function expandIPv6(address: string): string[] | null {
  let text = address.toLowerCase();
  // An embedded IPv4 tail (e.g. ::1.2.3.4) becomes two hex groups.
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4[1]!.split('.').map(Number) as [number, number, number, number];
    text =
      text.slice(0, -v4[1]!.length) +
      `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', tail] = text.split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const missing = 8 - left.length - right.length;
  if (tail === undefined ? missing !== 0 : missing < 0) return null;
  return [...left, ...Array<string>(tail === undefined ? 0 : missing).fill('0'), ...right];
}

/** Request context of the current request (id, minimised client), if any. */
export function auditRequestContext(): {
  requestId: string | null;
  ipPrefix: string | null;
  userAgent: string | null;
} {
  const context = currentRequestContext();
  const userAgent = context?.client?.userAgent
    ? clip(context.client.userAgent, MAX_USER_AGENT)
    : '';
  return {
    requestId: context?.requestId ? clip(context.requestId, 128) || null : null,
    ipPrefix: ipNetworkPrefix(context?.client?.ip ?? null),
    userAgent: userAgent === '' ? null : userAgent,
  };
}

/**
 * The session of an admin actor: the one given, else the session the admin authenticator resolved
 * for this request when it belongs to the same admin.
 */
function actorSessionOf(actor: { adminId: string; sessionId?: string | null }): string | null {
  if (actor.sessionId !== undefined) return actor.sessionId;
  const session = currentRequestContext()?.adminSession;
  return session?.adminId === actor.adminId ? session.sessionId : null;
}

/** Appends one audit record (inside the caller's transaction when given one). */
export async function recordAdminAudit(
  db: AuditWriter,
  event: AdminAuditEventInput,
): Promise<void> {
  const actor = event.actor;
  const label = actor.type === 'operator' ? clip(actor.label, 200) || 'unknown' : null;
  const host = actor.type === 'operator' && actor.host ? clip(actor.host, 255) || null : null;
  const target =
    event.targetAdminId != null
      ? { type: 'admin_identity', id: event.targetAdminId }
      : (event.target ?? null);
  const context = auditRequestContext();
  await db.adminAuditEvent.create({
    data: {
      action: event.action,
      outcome: event.outcome,
      actorType: actor.type,
      actorAdminId: actor.type === 'admin' ? actor.adminId : null,
      actorLabel: label,
      actorSessionId: actor.type === 'admin' ? actorSessionOf(actor) : null,
      targetAdminId: event.targetAdminId ?? null,
      targetType: target ? clip(target.type, 40) : null,
      targetId: target ? clip(target.id, 100) : null,
      host,
      requestId: context.requestId,
      ipPrefix: context.ipPrefix,
      userAgent: context.userAgent,
      details: redactAuditPayload(event.details ?? {}),
      ...(event.before ? { before: redactAuditPayload(event.before) } : {}),
      ...(event.after ? { after: redactAuditPayload(event.after) } : {}),
    },
    select: { id: true },
  });
}
