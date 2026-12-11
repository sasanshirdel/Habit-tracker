import type { IncomingMessage, ServerResponse } from 'node:http';
import { Body, Delete, Get, HttpCode, HttpStatus, Param, Post, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type {
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/server';
import { AdminBeforeMfa, AdminSelfService, RequireAdminStepUp } from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import type { Env } from '../../config/env.js';
import { RateLimit } from '../../rate-limit/index.js';
import { LoginLockedError } from '../identity/index.js';
import { resolvedAdminSession } from './admin-authenticator.js';
import { AdminController } from './admin-controller.decorator.js';
import { AdminMfaService, type AdminMfaSessionFacts } from './admin-mfa.service.js';
import { isStepUpFresh } from './admin-rbac.js';
import { adminCsrfTokenFor, setAdminSessionCookie } from './admin-session-cookie.js';
import { AdminSessionService, type ActiveAdminSession } from './admin-session.service.js';
import {
  adminIdParamSchema,
  adminMfaVerifyBodySchema,
  adminPasskeyAuthenticationOptionsBodySchema,
  adminPasskeyRegistrationBodySchema,
  type AdminPasskeyAuthenticationOptionsInput,
  type AdminPasskeyListResponse,
  type AdminPasskeyRegisteredResponse,
  type AdminPasskeyRegistrationInput,
  adminTotpConfirmBodySchema,
  type AdminMfaCompletedResponse,
  type AdminMfaStatusResponse,
  type AdminMfaVerifyInput,
  type AdminRecoveryCodesResponse,
  type AdminTotpConfirmInput,
  type AdminTotpEnrolmentResponse,
} from './admin.schemas.js';

/**
 * Admin multi-factor authentication under `/api/v1/admin/mfa` (backlog P10-03, ADR-0084). Not in
 * the OpenAPI document (ADR-0005).
 *
 * Reachable with a password-only session (`@AdminBeforeMfa()`): `GET /` (what is enrolled),
 * `POST totp/enrolment` (first factor only, while none is confirmed), `POST
 * totp/enrolment/confirm` and `POST verify`. A successful confirmation or verification completes
 * MFA: the session token is **rotated** and a new cookie and CSRF token are returned.
 * MFA-complete only (default level): `POST recovery-codes` (new set, old ones void) and
 * `DELETE totp` (never the last factor) — own-account routes (`@AdminSelfService()`) that change
 * MFA settings, so they also need a fresh step-up (P10-04, ADR-0086, PRD §4.5). Code-checking routes use the `admin-mfa` rate-limit class
 * on top of the per-admin lockout.
 *
 * Passkeys (ADR-0088): `POST passkeys/registration/options` and `POST passkeys/registration/verify`
 * (`@AdminBeforeMfa()`: the first factor from a password-only session — which completes MFA like
 * a TOTP confirmation — or, once a factor exists, an MFA-complete session with a fresh step-up,
 * checked by the service), `POST passkeys/authentication/options` (`{ purpose: "sign_in" |
 * "step_up" }`), then `POST verify` with `{ method: "passkey", response }` (sign-in) or
 * `POST /admin/auth/step-up` with the same body (step-up); `GET passkeys` (own list) and
 * `DELETE passkeys/:id` (step-up, never the last factor).
 */
@AdminController('mfa')
export class AdminMfaController {
  private readonly stepUpMaxAgeMs: number;

  constructor(
    private readonly mfa: AdminMfaService,
    private readonly sessions: AdminSessionService,
    config: ConfigService<Env, true>,
  ) {
    this.stepUpMaxAgeMs = config.get('ADMIN_STEP_UP_MAX_AGE_MINUTES', { infer: true }) * 60_000;
  }

  @AdminBeforeMfa()
  @Get()
  async status(@Req() req: IncomingMessage): Promise<AdminMfaStatusResponse> {
    return this.mfa.status(currentSession(req).adminId);
  }

  @AdminBeforeMfa()
  @RateLimit('admin-mfa')
  @HttpCode(HttpStatus.OK)
  @Post('totp/enrolment')
  async beginTotp(@Req() req: IncomingMessage): Promise<AdminTotpEnrolmentResponse> {
    const session = currentSession(req);
    return this.mfa.beginTotpEnrolment(session.adminId, session);
  }

  @AdminBeforeMfa()
  @RateLimit('admin-mfa')
  @HttpCode(HttpStatus.OK)
  @Post('totp/enrolment/confirm')
  async confirmTotp(
    @Body(new ZodValidationPipe(adminTotpConfirmBodySchema)) body: AdminTotpConfirmInput,
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<AdminMfaCompletedResponse> {
    const session = currentSession(req);
    const { recoveryCodes } = await withRetryAfter(res, () =>
      this.mfa.confirmTotpEnrolment(session.adminId, body.code),
    );
    const completed = await this.complete(session, res);
    return recoveryCodes ? { ...completed, recoveryCodes } : completed;
  }

  @AdminBeforeMfa()
  @RateLimit('admin-mfa')
  @HttpCode(HttpStatus.OK)
  @Post('verify')
  async verify(
    @Body(new ZodValidationPipe(adminMfaVerifyBodySchema)) body: AdminMfaVerifyInput,
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<AdminMfaCompletedResponse> {
    const session = currentSession(req);
    await withRetryAfter(res, () =>
      body.method === 'passkey'
        ? this.mfa.verifyPasskey(session.adminId, session.sessionId, body.response, 'sign_in')
        : this.mfa.verify(session.adminId, body.method, body.code),
    );
    return this.complete(session, res);
  }

  @AdminBeforeMfa()
  @RateLimit('admin-mfa')
  @HttpCode(HttpStatus.OK)
  @Post('passkeys/registration/options')
  async passkeyRegistrationOptions(
    @Req() req: IncomingMessage,
  ): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const session = currentSession(req);
    return this.mfa.beginPasskeyRegistration(session.adminId, this.facts(session));
  }

  @AdminBeforeMfa()
  @RateLimit('admin-mfa')
  @HttpCode(HttpStatus.OK)
  @Post('passkeys/registration/verify')
  async passkeyRegistrationVerify(
    @Body(new ZodValidationPipe(adminPasskeyRegistrationBodySchema))
    body: AdminPasskeyRegistrationInput,
    @Req() req: IncomingMessage,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<AdminPasskeyRegisteredResponse> {
    const session = currentSession(req);
    const { passkey, recoveryCodes } = await this.mfa.completePasskeyRegistration(
      session.adminId,
      this.facts(session),
      body.response,
      body.name,
    );
    if (session.mfaVerified) {
      return recoveryCodes ? { passkey, recoveryCodes } : { passkey };
    }
    // The identity's first factor: MFA is complete now (session rotated).
    const completed = await this.complete(session, res);
    return recoveryCodes ? { passkey, ...completed, recoveryCodes } : { passkey, ...completed };
  }

  @AdminBeforeMfa()
  @RateLimit('admin-mfa')
  @HttpCode(HttpStatus.OK)
  @Post('passkeys/authentication/options')
  async passkeyAuthenticationOptions(
    @Body(new ZodValidationPipe(adminPasskeyAuthenticationOptionsBodySchema))
    body: AdminPasskeyAuthenticationOptionsInput,
    @Req() req: IncomingMessage,
  ): Promise<PublicKeyCredentialRequestOptionsJSON> {
    const session = currentSession(req);
    return this.mfa.passkeyAuthenticationOptions(
      session.adminId,
      this.facts(session),
      body.purpose,
    );
  }

  @AdminSelfService()
  @Get('passkeys')
  async listPasskeys(@Req() req: IncomingMessage): Promise<AdminPasskeyListResponse> {
    return { passkeys: await this.mfa.listPasskeys(currentSession(req).adminId) };
  }

  @AdminSelfService()
  @RequireAdminStepUp()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('passkeys/:id')
  async removePasskey(
    @Param('id', new ZodValidationPipe(adminIdParamSchema)) id: string,
    @Req() req: IncomingMessage,
  ): Promise<void> {
    await this.mfa.removePasskey(currentSession(req).adminId, id);
  }

  @AdminSelfService()
  @RequireAdminStepUp()
  @RateLimit('admin-mfa')
  @HttpCode(HttpStatus.OK)
  @Post('recovery-codes')
  async regenerateRecoveryCodes(@Req() req: IncomingMessage): Promise<AdminRecoveryCodesResponse> {
    return { recoveryCodes: await this.mfa.regenerateRecoveryCodes(currentSession(req).adminId) };
  }

  @AdminSelfService()
  @RequireAdminStepUp()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('totp')
  async removeTotp(@Req() req: IncomingMessage): Promise<void> {
    await this.mfa.removeTotp(currentSession(req).adminId);
  }

  private facts(session: ActiveAdminSession): AdminMfaSessionFacts {
    return {
      sessionId: session.sessionId,
      mfaVerified: session.mfaVerified,
      stepUpFresh: isStepUpFresh(session, this.stepUpMaxAgeMs, new Date()),
    };
  }

  /** Rotates the session into an MFA-complete one and sets its cookie. */
  private async complete(
    session: ActiveAdminSession,
    res: ServerResponse,
  ): Promise<AdminMfaCompletedResponse> {
    const upgraded = await this.sessions.upgradeToMfa(session.sessionId);
    if (!upgraded) {
      throw new ApiException(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Not signed in.');
    }
    setAdminSessionCookie(res, upgraded.token, upgraded.expiresAt);
    return {
      mfaVerified: true,
      expiresAt: upgraded.expiresAt.toISOString(),
      csrfToken: adminCsrfTokenFor(upgraded.token),
    };
  }
}

function currentSession(req: IncomingMessage): ActiveAdminSession {
  const current = resolvedAdminSession(req);
  if (!current)
    throw new ApiException(HttpStatus.UNAUTHORIZED, 'UNAUTHENTICATED', 'Not signed in.');
  return current.session;
}

async function withRetryAfter<T>(res: ServerResponse, op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (error) {
    if (error instanceof LoginLockedError) {
      res.setHeader('Retry-After', String(error.retryAfterSeconds));
    }
    throw error;
  }
}
