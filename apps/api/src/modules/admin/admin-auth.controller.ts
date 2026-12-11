import type { IncomingMessage, ServerResponse } from 'node:http';
import { Body, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AdminBeforeMfa, AdminPublic, AdminSelfService } from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { RateLimit } from '../../rate-limit/index.js';
import type { Env } from '../../config/env.js';
import { LoginLockedError } from '../identity/index.js';
import { AdminAuditService } from './admin-audit.service.js';
import { AdminAuthService } from './admin-auth.service.js';
import { AdminMfaService, AdminPasskeyRequiredError } from './admin-mfa.service.js';
import { permissionsOf, stepUpFreshUntil } from './admin-rbac.js';
import { AdminSessionService } from './admin-session.service.js';
import { resolvedAdminSession } from './admin-authenticator.js';
import { AdminController } from './admin-controller.decorator.js';
import {
  adminCsrfTokenFor,
  clearAdminSessionCookie,
  readAdminSessionCookie,
  setAdminSessionCookie,
} from './admin-session-cookie.js';
import {
  adminLoginBodySchema,
  adminStepUpBodySchema,
  type AdminLoginInput,
  type AdminLoginResponse,
  type AdminSessionResponse,
  type AdminStepUpInput,
  type AdminStepUpResponse,
} from './admin.schemas.js';

/**
 * Admin sign-in, session read and sign-out under `/api/v1/admin/auth` (backlog P10-01,
 * ADR-0083). Not in the OpenAPI document (ADR-0005).
 *
 * - `POST login` — `@AdminPublic()`: admin origins only, rate-limit class `admin-auth` (5 per
 *   15 min per client address, fails closed) plus the per-address lockout; sets
 *   `__Host-admin_session` for a password-only session (MFA pending, ≤ 5 min).
 * - `GET session` — `@AdminBeforeMfa()`: any live admin session; who it is only after MFA.
 * - `POST logout` — `@AdminPublic({ session: 'optional' })`: 204 with or without a session; the
 *   admin CSRF token is required when a live session is presented.
 * - `POST step-up` — `@AdminSelfService()` (P10-04, ADR-0086): an MFA-complete session re-verifies
 *   a TOTP code or a passkey assertion (`{ method: "passkey", response }` after
 *   `POST /admin/mfa/passkeys/authentication/options` with purpose `step_up`, ADR-0088); sensitive permissions then work for `ADMIN_STEP_UP_MAX_AGE_MINUTES`. Rotates the
 *   session token (new cookie and CSRF token), rate-limit class `admin-mfa` + the per-admin MFA
 *   lockout, audited (`admin.auth.step_up`, success and refusal).
 * No sign-up, password reset or admin creation exists over HTTP (P10-02 is an operator CLI).
 */
@AdminController('auth')
export class AdminAuthController {
  private readonly stepUpMaxAgeMs: number;

  constructor(
    private readonly auth: AdminAuthService,
    private readonly mfa: AdminMfaService,
    private readonly sessions: AdminSessionService,
    private readonly audit: AdminAuditService,
    config: ConfigService<Env, true>,
  ) {
    this.stepUpMaxAgeMs = config.get('ADMIN_STEP_UP_MAX_AGE_MINUTES', { infer: true }) * 60_000;
  }

  @AdminPublic()
  @RateLimit('admin-auth')
  @HttpCode(HttpStatus.OK)
  @Post('login')
  async login(
    @Body(new ZodValidationPipe(adminLoginBodySchema)) body: AdminLoginInput,
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<AdminLoginResponse> {
    let result;
    try {
      result = await this.auth.login(body, readAdminSessionCookie(req));
    } catch (error) {
      if (error instanceof LoginLockedError) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }
    if (result.kind !== 'signed-in') {
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'INVALID_CREDENTIALS',
        'Invalid email or password.',
      );
    }
    setAdminSessionCookie(res, result.token, result.expiresAt);
    return {
      mfaRequired: true,
      expiresAt: result.expiresAt.toISOString(),
      csrfToken: adminCsrfTokenFor(result.token),
    };
  }

  @AdminBeforeMfa()
  @Get('session')
  async session(@Req() req: IncomingMessage): Promise<AdminSessionResponse> {
    const current = resolvedAdminSession(req);
    const view = current ? await this.auth.view(current.session) : null;
    if (!current || !view) {
      throw new ApiException(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Not signed in.');
    }
    const stepUpUntil = view.admin ? stepUpFreshUntil(current.session, this.stepUpMaxAgeMs) : null;
    return {
      admin: view.admin,
      permissions: view.admin ? permissionsOf(view.admin.role) : [],
      stepUpExpiresAt: stepUpUntil ? stepUpUntil.toISOString() : null,
      mfaVerified: view.mfaVerified,
      expiresAt: view.expiresAt.toISOString(),
      idleExpiresAt: view.idleExpiresAt.toISOString(),
      csrfToken: adminCsrfTokenFor(current.token),
    };
  }

  @AdminSelfService()
  @RateLimit('admin-mfa')
  @HttpCode(HttpStatus.OK)
  @Post('step-up')
  async stepUp(
    @Body(new ZodValidationPipe(adminStepUpBodySchema)) body: AdminStepUpInput,
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<AdminStepUpResponse> {
    const current = resolvedAdminSession(req);
    if (!current) {
      throw new ApiException(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Not signed in.');
    }
    const { adminId, sessionId } = current.session;
    const method = 'code' in body ? 'totp' : 'passkey';
    const audit = (outcome: 'success' | 'refused', reason?: string) =>
      this.audit.record({
        action: 'admin.auth.step_up',
        outcome,
        actor: { type: 'admin', adminId, sessionId },
        targetAdminId: adminId,
        details: reason ? { method, reason } : { method },
      });
    try {
      if ('code' in body) {
        await this.mfa.verify(adminId, 'totp', body.code, new Date(), 'step_up');
      } else {
        await this.mfa.verifyPasskey(adminId, sessionId, body.response, 'step_up');
      }
    } catch (error) {
      const locked = error instanceof LoginLockedError;
      if (locked) res.setHeader('Retry-After', String(error.retryAfterSeconds));
      const reason = locked
        ? 'locked'
        : error instanceof AdminPasskeyRequiredError
          ? 'passkey_required'
          : error instanceof ApiException && error.getStatus() === 503
            ? 'unavailable'
            : 'invalid_code';
      await audit('refused', reason);
      throw error;
    }
    const now = new Date();
    const rotated = await this.sessions.stepUp(sessionId, now);
    if (!rotated) {
      throw new ApiException(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Not signed in.');
    }
    await audit('success');
    setAdminSessionCookie(res, rotated.token, rotated.expiresAt);
    return {
      stepUpExpiresAt: new Date(now.getTime() + this.stepUpMaxAgeMs).toISOString(),
      expiresAt: rotated.expiresAt.toISOString(),
      csrfToken: adminCsrfTokenFor(rotated.token),
    };
  }

  @AdminPublic({ session: 'optional' })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('logout')
  async logout(
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<void> {
    const current = resolvedAdminSession(req)?.session;
    await this.auth.logout(
      readAdminSessionCookie(req),
      current ? { adminId: current.adminId, sessionId: current.sessionId } : undefined,
    );
    clearAdminSessionCookie(res);
  }
}
