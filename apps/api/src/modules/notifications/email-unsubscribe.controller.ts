import { Controller, Get, HttpCode, HttpStatus, Post, Query } from '@nestjs/common';
import { NOTIFICATION_CATEGORIES, type EmailUnsubscribeResult } from '@habit/shared-types';
import { z } from 'zod';
import { Public } from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, component, errorEnvelopeWith } from '../../openapi/index.js';
import { RateLimit } from '../../rate-limit/index.js';
import { UNSUBSCRIBE_TOKEN_MAX_LENGTH } from './email-unsubscribe-token.js';
import {
  EmailUnsubscribeService,
  UnsubscribeTokenInvalidError,
} from './email-unsubscribe.service.js';
import { AvailableDuringMaintenance } from '../../common/system/index.js';

export const emailUnsubscribeQuerySchema = z.strictObject({
  token: z
    .string()
    .min(1)
    .max(UNSUBSCRIBE_TOKEN_MAX_LENGTH)
    .meta({ description: 'The signed token from the email link.' }),
});

export const emailUnsubscribeResultSchema = component(
  z.strictObject({
    category: z.enum(NOTIFICATION_CATEGORIES),
    channel: z.literal('email'),
  }),
  {
    id: 'EmailUnsubscribeResult',
    description: 'The notification category whose email channel the link turns (or turned) off.',
  },
);

export const emailUnsubscribeInvalidErrorSchema = component(
  errorEnvelopeWith(z.literal('INVALID_TOKEN'), z.unknown().optional()),
  {
    id: 'EmailUnsubscribeInvalidError',
    description:
      '400 `INVALID_TOKEN`: the unsubscribe link is malformed, tampered with, expired, signed with a retired key or for a deleted account — indistinguishable on purpose.',
  },
);

const NOTE =
  'No sign-in: the signed token (60 days, scoped to one user, one category and the email ' +
  'channel) is the only credential. Rate-limit class `auth` (per address).';

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof UnsubscribeTokenInvalidError) {
      throw new ApiException(
        HttpStatus.BAD_REQUEST,
        'INVALID_TOKEN',
        'The link is invalid or expired.',
      );
    }
    throw error;
  }
}

/**
 * Unsubscribe links of notification emails (backlog P8-06, ADR-0072) under
 * `/api/v1/notifications/unsubscribe`. `GET` only checks (the web confirm page shows what will
 * change; mail scanners that open links change nothing); `POST` turns the category's email
 * preference off — the RFC 8058 one-click target of the `List-Unsubscribe` header (body
 * `List-Unsubscribe=One-Click`, ignored) and the confirm page's button.
 */
@ApiTag('Notifications', 'Your in-app notifications and notification preferences.')
@Public()
@RateLimit('auth')
@AvailableDuringMaintenance()
@Controller('notifications/unsubscribe')
export class EmailUnsubscribeController {
  constructor(private readonly unsubscribes: EmailUnsubscribeService) {}

  @ApiDoc({
    operationId: 'checkEmailUnsubscribe',
    summary: 'Check an unsubscribe link',
    description: `Which category the emailed link would stop; changes nothing. ${NOTE}`,
    responses: {
      200: { description: 'Valid link.', schema: emailUnsubscribeResultSchema },
      400: { description: 'Invalid or expired link.', schema: emailUnsubscribeInvalidErrorSchema },
    },
  })
  @Get()
  check(
    @Query(new ZodValidationPipe(emailUnsubscribeQuerySchema)) query: { token: string },
  ): Promise<EmailUnsubscribeResult> {
    return mapped(async () => ({
      ...(await this.unsubscribes.check(query.token)),
      channel: 'email' as const,
    }));
  }

  @ApiDoc({
    operationId: 'emailUnsubscribe',
    summary: 'Unsubscribe from notification emails',
    description: `Turns email off for the link’s category (idempotent). RFC 8058 one-click target. ${NOTE}`,
    responses: {
      200: { description: 'Unsubscribed.', schema: emailUnsubscribeResultSchema },
      400: { description: 'Invalid or expired link.', schema: emailUnsubscribeInvalidErrorSchema },
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post()
  unsubscribe(
    @Query(new ZodValidationPipe(emailUnsubscribeQuerySchema)) query: { token: string },
  ): Promise<EmailUnsubscribeResult> {
    return mapped(async () => ({
      ...(await this.unsubscribes.unsubscribe(query.token)),
      channel: 'email' as const,
    }));
  }
}
