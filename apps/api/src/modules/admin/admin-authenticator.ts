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
} from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import type { Env } from '../../config/env.js';
import {
  adminCsrfTokenFor,
  adminCsrfTokenMatches,
  clearAdminSessionCookie,
  readAdminSessionCookie,
} from './admin-session-cookie.js';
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
 * Then the admin principal is attached for `@CurrentAdmin()`. Logs only reasons, never cookies,
 * tokens, origins or addresses.
 */
@Injectable()
export class AdminRequestAuthenticator implements AdminAuthenticator {
  private readonly logger = new Logger('AdminAuth');
  private readonly trustedOrigins: ReadonlySet<string>;

  constructor(
    private readonly sessions: AdminSessionService,
    config: ConfigService<Env, true>,
  ) {
    this.trustedOrigins = new Set(config.get('ADMIN_CORS_ORIGINS', { infer: true }));
  }

  async authenticate(
    req: IncomingMessage,
    res: ServerResponse,
    access: AdminAccess,
  ): Promise<void> {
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
    if (access === 'mfa' && !session.mfaVerified) {
      throw new ApiException(
        HttpStatus.FORBIDDEN,
        'ADMIN_MFA_REQUIRED',
        'Complete multi-factor authentication first.',
      );
    }
    resolved.set(req, { session, token });
    attachAdminPrincipal(req, {
      adminId: session.adminId,
      sessionId: session.sessionId,
      mfaVerified: session.mfaVerified,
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
