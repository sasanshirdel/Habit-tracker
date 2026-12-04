import type { IncomingMessage } from 'node:http';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { PushDevice, PushDeviceList, PushPublicKey } from '@habit/shared-types';
import type { PushSubscriptionSaveRequest, PushUnsubscribeRequest } from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import {
  ApiDoc,
  ApiTag,
  apiErrorSchema,
  validationFailedErrorSchema,
} from '../../openapi/index.js';
import { describeClient } from '../identity/index.js';
import { toPushApiError } from './push-api.errors.js';
import { PushSubscriptionService } from './push-subscription.service.js';
import {
  pushDeviceListSchema,
  pushDeviceSchema,
  pushPublicKeySchema,
  pushSubscriptionBodySchema,
  pushSubscriptionIdParamSchema,
  pushSubscriptionNotFoundErrorSchema,
  pushUnsubscribeBodySchema,
} from './push.schemas.js';

const NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Another user’s subscription answers 404 exactly like a missing one.';

const invalid = { description: 'Malformed input.', schema: validationFailedErrorSchema };

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toPushApiError(error);
  }
}

/**
 * Web Push subscriptions (backlog P8-05, ADR-0071) under `/api/v1/push`. A subscription is bound
 * to the session that created it; its endpoint and keys are never returned.
 */
@ApiTag('Push', 'Web Push: the server key and the browsers that receive your notifications.')
@Controller('push')
export class PushController {
  constructor(private readonly push: PushSubscriptionService) {}

  @ApiDoc({
    operationId: 'getPushPublicKey',
    summary: 'Web Push key',
    description: `Whether Web Push is available and the VAPID public key for \`PushManager.subscribe\`. ${NOTE}`,
    responses: { 200: { description: 'The key.', schema: pushPublicKeySchema } },
  })
  @Get('public-key')
  publicKey(): PushPublicKey {
    return this.push.publicKey();
  }

  @ApiDoc({
    operationId: 'listPushSubscriptions',
    summary: 'Your push devices',
    description: `Browsers with push on for your account, newest first (\`current\` marks this session’s). ${NOTE}`,
    responses: { 200: { description: 'The devices.', schema: pushDeviceListSchema } },
  })
  @Get('subscriptions')
  list(@CurrentUser() user: RequestPrincipal): Promise<PushDeviceList> {
    return this.push.list(user.userId, user.sessionId);
  }

  @ApiDoc({
    operationId: 'savePushSubscription',
    summary: 'Turn on push for this browser',
    description: `Stores this browser’s subscription for this session (upsert by endpoint; the same browser subscribing again moves it to you). 400 when the endpoint is not an https URL of a known push service; 503 \`SERVICE_UNAVAILABLE\` when the server has no VAPID keys. ${NOTE}`,
    responses: {
      200: { description: 'The device.', schema: pushDeviceSchema },
      400: invalid,
      503: { description: 'Web Push is not configured.', schema: apiErrorSchema },
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post('subscriptions')
  save(
    @CurrentUser() user: RequestPrincipal,
    @Req() req: IncomingMessage,
    @Body(new ZodValidationPipe(pushSubscriptionBodySchema)) body: PushSubscriptionSaveRequest,
  ): Promise<PushDevice> {
    return mapped(() => this.push.save(user.userId, user.sessionId, describeClient(req), body));
  }

  @ApiDoc({
    operationId: 'unsubscribePush',
    summary: 'Turn off push for this browser',
    description: `Removes your subscription with this endpoint, if any (idempotent; used on sign-out). ${NOTE}`,
    responses: { 204: { description: 'Removed.' }, 400: invalid },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('subscriptions/unsubscribe')
  async unsubscribe(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(pushUnsubscribeBodySchema)) body: PushUnsubscribeRequest,
  ): Promise<void> {
    await this.push.unsubscribe(user.userId, body.endpoint);
  }

  @ApiDoc({
    operationId: 'deletePushSubscription',
    summary: 'Remove a push device',
    description: `Stops push to that browser. ${NOTE}`,
    responses: {
      204: { description: 'Removed.' },
      400: invalid,
      404: { description: 'Not one of yours.', schema: pushSubscriptionNotFoundErrorSchema },
    },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('subscriptions/:subscriptionId')
  async remove(
    @CurrentUser() user: RequestPrincipal,
    @Param('subscriptionId', new ZodValidationPipe(pushSubscriptionIdParamSchema)) id: string,
  ): Promise<void> {
    await mapped(() => this.push.remove(user.userId, id));
  }
}
