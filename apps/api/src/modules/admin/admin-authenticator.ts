import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CSRF_HEADER_NAME } from '@habit/shared-types';
import {
  attachAdminPrincipal,
  checkRequestOrigin,
  isUnsafeMethod,
  type AdminAccess,
  type AdminAuthenticator,
  type AdminRouteRequirement,
} from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import {
  setRequestAdminSession,
  setRequestClient,
} from '../../common/request/request-context.js';
import type { Env } from '../../config/env.js';
import { AdminAuditService } from './admin-audit.service.js';
import {
  adminCsrfTokenFor,
  adminCsrfTokenMatches,
  clearAdminSessionCookie,
  readAdminSessionCookie,
} from './admin-session-cookie.js';
import { isStepUpFresh, roleHasPermission } from './admin-rbac.js';
import { AdminSessionService, type ActiveAdminSession } from './admin-session.service.js';

const CSRF_HEADER_LOWER = CSRF_HEADER_NAME.toLowerCase();

/** Per-request cache, so the controller reuses the session the authenticator resolved. */
const resolved = new WeakMap<IncomingMessage, { session: ActiveAdminSession; token: string }>();

/** The admin session the authenticator resolved for this request (with its token), if any. */
export function resolvedAdminSession(
  req: IncomingMessage,
): { session: ActiveAdminSession; token: string } | undefined {
  return resolved.get(req);
}

/**
 * Authentication of `/api/v1/admin/*` (backlog P10-01, ADR-0083), called by the global
 * `AuthGuard` for every admin route — that guard never applies the customer session there.
 *
 * 1. **Origin** (every method, not only unsafe ones): an `Origin` that is not exactly one of
 *    `ADMIN_CORS_ORIGINS`, `Origin: null`, or a cross-site `Sec-Fetch-Site` → 403 `CSRF_FAILED`.
 *    The customer web origins are never admin origins (checked at start-up), so the customer app
 *    cannot drive the admin API from a browser; requests without either header (not a browser)
 *    pass this layer.
 * 2. `public` routes stop here (sign-in).
 * 3. The `__Host-admin_session` cookie must open an active admin session (separate table; the
 *    customer cookie is never read) → else 401 `UNAUTHENTICATED`, and a dead cookie is cleared.
 *    `optional` routes continue without one.
 * 4. **CSRF token** on unsafe methods: `X-CSRF-Token` must equal the admin token of this session
 *    (`habit/admin-csrf/v1`; a customer token never matches) → else 403 `CSRF_FAILED`.
 * 5. **MFA level:** routes not marked `@AdminBeforeMfa()` need a session that completed MFA →
 *    else 403 `ADMIN_MFA_REQUIRED`.
 * 6. **Permission** (P10-04, ADR-0086), at the `mfa` level: the route must declare a permission
 *    (`@RequireAdminPermission()`) or `@AdminSelfService()` — an undeclared route is refused to
 *    everyone (deny by default; the module also refuses to start with one) — and the identity's
 *    current role must hold it → else 403 `ADMIN_PERMISSION_DENIED`.
 * 7. **Step-up** (P10-04): a step-up permission or `@RequireAdminStepUp()` route needs a second
 *    factor verified within `ADMIN_STEP_UP_MAX_AGE_MINUTES` (MFA completion or
 *    `POST /admin/auth/step-up`) → else 403 `ADMIN_STEP_UP_REQUIRED`.
 * Then the admin principal is attached for `@CurrentAdmin()`. Logs only reasons, never cookies,
 * tokens, origins or addresses.
 *
 * Admin audit log (P10-05, ADR-0087): every admin request records its client (address and user
 * agent, minimised by the audit writer) and resolved session in the request context, and every
 * refusal at steps 6 and 7 is audited as `admin.access.denied` (permission, reason, route).
 */
@Injectable()
export class AdminRequestAuthenticator implements AdminAuthenticator {
  private readonly logger = new Logger('AdminAuth');
  private readonly trustedOrigins: ReadonlySet<string>;
  private readonly stepUpMaxAgeMs: number;

  constructor(
    private readonly sessions: AdminSessionService,
    private readonly audit: AdminAuditService,
    config: ConfigService<Env, true>,
  ) {
    this.trustedOrigins = new Set(config.get('ADMIN_CORS_ORIGINS', { infer: true }));
    this.stepUpMaxAgeMs = config.get('ADMIN_STEP_UP_MAX_AGE_MINUTES', { infer: true }) * 60_000;
  }

  async authenticate(
    req: IncomingMessage,
    res: ServerResponse,
    access: AdminAccess,
    requirement: AdminRouteRequirement,
  ): Promise<void> {
    const userAgent = req.headers['user-agent'];
    setRequestClient({
      ip: (req as IncomingMessage & { ip?: string }).ip ?? null,
      userAgent: typeof userAgent === 'string' ? userAgent : null,
    });
    const rejection = checkRequestOrigin(req, this.trustedOrigins);
    if (rejection) this.csrfFailed(req, rejection);
    if (access === 'public') return;

    const token = readAdminSessionCookie(req);
    const session = token === undefined ? null : await this.sessions.resolve(token);
    if (!session || token === undefined) {
      if (token !== undefined) clearAdminSessionCookie(res);
      if (access === 'optional') return;
      throw new ApiException(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Not signed in.');
    }
    if (
      isUnsafeMethod(req.method) &&
      !adminCsrfTokenMatches(req.headers[CSRF_HEADER_LOWER], adminCsrfTokenFor(token))
    ) {
      this.csrfFailed(
        req,
        req.headers[CSRF_HEADER_LOWER] === undefined ? 'token-missing' : 'token-mismatch',
      );
    }
    setRequestAdminSession({ adminId: session.adminId, sessionId: session.sessionId });
    if (access === 'mfa' && !session.mfaVerified) {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'ADMIN_MFA_REQUIRED',
        'Complete multi-factor authentication first.',
      );
    }
    if (access === 'mfa') await this.authorize(req, session, requirement);
    resolved.set(req, { session, token });
    attachAdminPrincipal(req, {
      adminId: session.adminId,
      sessionId: session.sessionId,
      mfaVerified: session.mfaVerified,
      role: session.role,
    });
  }

  /** Steps 6 and 7: the declared permission, held by the role, and a fresh step-up if needed. */
  private async authorize(
    req: IncomingMessage,
    session: ActiveAdminSession,
    requirement: AdminRouteRequirement,
  ): Promise<void> {
    const { permission } = requirement;
    if (
      permission === null ||
      (permission !== 'self' && !roleHasPermission(session.role, permission))
    ) {
      const reason = permission === null ? 'undeclared' : 'role';
      this.logger.log({ msg: 'admin permission denied', reason, method: req.method });
      await this.denied(req, session, permission, reason);
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'ADMIN_PERMISSION_DENIED',
        'Your admin role does not allow this action.',
      );
    }
    if (requirement.stepUp && !isStepUpFresh(session, this.stepUpMaxAgeMs, new Date())) {
      await this.denied(req, session, permission, 'step_up_required');
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'ADMIN_STEP_UP_REQUIRED',
        'Confirm your second factor again to continue.',
      );
    }
  }

  /** Audits a refused authorization (best effort: the refusal stands even if the write fails). */
  private denied(
    req: IncomingMessage,
    session: ActiveAdminSession,
    permission: string | null,
    reason: 'undeclared' | 'role' | 'step_up_required',
  ): Promise<void> {
    const route = (req as IncomingMessage & { route?: { path?: unknown } }).route?.path;
    return this.audit.recordBestEffort({
      action: 'admin.access.denied',
      outcome: 'refused',
      actor: { type: 'admin', adminId: session.adminId, sessionId: session.sessionId },
      details: {
        reason,
        permission,
        role: session.role,
        method: req.method ?? null,
        route: typeof route === 'string' ? route : null,
      },
    });
  }

  private csrfFailed(req: IncomingMessage, reason: string): never {
    this.logger.log({ msg: 'admin csrf check failed', reason, method: req.method });
    throw new ApiException(
      HttpStatus.FORBIDDEN,
      'CSRF_FAILED',
      'Request rejected: missing or invalid CSRF protection.',
    );
  }
}
