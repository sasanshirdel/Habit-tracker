import type { IncomingMessage, ServerResponse } from 'node:http';
import { Body, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { AdminBeforeMfa, AdminPublic } from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { RateLimit } from '../../rate-limit/index.js';
import { LoginLockedError } from '../identity/index.js';
import { AdminAuthService } from './admin-auth.service.js';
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
  type AdminLoginInput,
  type AdminLoginResponse,
  type AdminSessionResponse,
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
 * No sign-up, password reset or admin creation exists over HTTP (P10-02 is an operator CLI).
 */
@AdminController('auth')
export class AdminAuthController {
  constructor(private readonly auth: AdminAuthService) {}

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
    return {
      admin: view.admin,
      mfaVerified: view.mfaVerified,
      expiresAt: view.expiresAt.toISOString(),
      idleExpiresAt: view.idleExpiresAt.toISOString(),
      csrfToken: adminCsrfTokenFor(current.token),
    };
  }

  @AdminPublic({ session: 'optional' })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('logout')
  async logout(
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<void> {
    await this.auth.logout(readAdminSessionCookie(req));
    clearAdminSessionCookie(res);
  }
}
