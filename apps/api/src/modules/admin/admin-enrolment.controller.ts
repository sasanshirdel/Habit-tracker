import type { ServerResponse } from 'node:http';
import { Body, HttpCode, HttpStatus, Post, Res } from '@nestjs/common';
import { AdminPublic } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { RateLimit } from '../../rate-limit/index.js';
import { LoginLockedError } from '../identity/index.js';
import { AdminController } from './admin-controller.decorator.js';
import { AdminEnrolmentService } from './admin-enrolment.service.js';
import {
  adminEnrolmentCompleteBodySchema,
  adminEnrolmentStartBodySchema,
  type AdminEnrolmentCompleteInput,
  type AdminEnrolmentCompleteResponse,
  type AdminEnrolmentStartInput,
  type AdminEnrolmentStartResponse,
} from './admin.schemas.js';

/**
 * Single-use admin enrolment under `/api/v1/admin/enrolment` (backlog P10-02, ADR-0085). Not in
 * the OpenAPI document (ADR-0005). Both routes are `@AdminPublic()` — the enrolment token printed
 * by the operator CLI is the credential — admin origins only, rate-limit class `admin-mfa`.
 *
 * - `POST start` `{ token, password }` → sets the password, returns a TOTP secret (once).
 * - `POST complete` `{ token, code }` → confirms TOTP, issues recovery codes (once), spends the
 *   token and activates the identity. No session is created; the admin then signs in.
 *
 * There is still no HTTP route that creates an admin: only the CLI creates the pending identity.
 */
@AdminController('enrolment')
export class AdminEnrolmentController {
  constructor(private readonly enrolment: AdminEnrolmentService) {}

  @AdminPublic()
  @RateLimit('admin-mfa')
  @HttpCode(HttpStatus.OK)
  @Post('start')
  async start(
    @Body(new ZodValidationPipe(adminEnrolmentStartBodySchema)) body: AdminEnrolmentStartInput,
  ): Promise<AdminEnrolmentStartResponse> {
    const started = await this.enrolment.start(body.token, body.password);
    return {
      secret: started.secret,
      otpauthUri: started.otpauthUri,
      expiresAt: started.expiresAt.toISOString(),
    };
  }

  @AdminPublic()
  @RateLimit('admin-mfa')
  @HttpCode(HttpStatus.OK)
  @Post('complete')
  async complete(
    @Body(new ZodValidationPipe(adminEnrolmentCompleteBodySchema))
    body: AdminEnrolmentCompleteInput,
    @Res({ passthrough: true }) res: ServerResponse,
  ): Promise<AdminEnrolmentCompleteResponse> {
    try {
      const { recoveryCodes } = await this.enrolment.complete(body.token, body.code);
      return { status: 'active', recoveryCodes };
    } catch (error) {
      if (error instanceof LoginLockedError) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }
  }
}
