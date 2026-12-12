import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  CAPTURE_LIMITS,
  type Capture,
  type CaptureConversion,
  type CaptureList,
} from '@habit/shared-types';
import type {
  CaptureConvertRequest,
  CaptureCreateRequest,
  CaptureExpectedVersionQuery,
  CaptureListQuery,
  CaptureUpdateRequest,
  CaptureVersionBody,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { Idempotent } from '../../common/idempotency/idempotent.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { CaptureService } from './capture.service.js';
import { toCaptureApiError } from './captures-api.errors.js';
import {
  captureConflictErrorSchema,
  captureConversionSchema,
  captureConvertBodySchema,
  captureCreateBodySchema,
  captureExpectedVersionParamsSchema,
  captureIdParamSchema,
  captureListParamsSchema,
  captureListSchema,
  captureNotFoundErrorSchema,
  captureSchema,
  captureUpdateBodySchema,
  captureVersionBodyParamsSchema,
} from './captures.schemas.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Private: another user’s capture answers 404 exactly like a missing one, and ' +
  'capture text is never logged.';

const notFound = { description: 'Not one of yours.', schema: captureNotFoundErrorSchema };
const conflict = { description: 'Conflict.', schema: captureConflictErrorSchema };
const invalid = { description: 'Malformed input.', schema: validationFailedErrorSchema };
const one = (description: string) => ({ description, schema: captureSchema });

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toCaptureApiError(error);
  }
}

const captureId = () => Param('captureId', new ZodValidationPipe(captureIdParamSchema));

/**
 * Quick capture API (backlog P5-04, ADR-0052) under `/api/v1/captures`. No `@Public`, so the
 * global `AuthGuard` requires a session and, for writes, the CSRF token; every query is
 * owner-scoped.
 */
@ApiTag('Captures', 'Quick capture: an inbox of notes to triage into tasks or journal entries.')
@RequiresModule('captures')
@Controller('captures')
export class CapturesController {
  constructor(private readonly captures: CaptureService) {}

  @ApiDoc({
    operationId: 'listCaptures',
    summary: 'Your captures',
    description:
      'Newest first. `status` `inbox` (default), `converted` or `discarded`; `inboxCount` is how ' +
      `many wait in the inbox. \`limit\` 1..${CAPTURE_LIMITS.listMax} (default ${CAPTURE_LIMITS.listDefault}), \`cursor\` from \`page.nextCursor\`. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'A page of captures.', schema: captureListSchema },
      400: invalid,
    },
  })
  @Get()
  list(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(captureListParamsSchema)) query: CaptureListQuery,
  ): Promise<CaptureList> {
    return mapped(() => this.captures.list(user.userId, query));
  }

  @ApiDoc({
    operationId: 'createCapture',
    summary: 'Capture a note',
    description: `Saves text to the inbox (at most ${CAPTURE_LIMITS.inboxMax} waiting: 409 \`CONFLICT\` \`inbox_limit\`). Append-only; send an operation id (\`X-Operation-Id\`) so a retry after a lost response never creates a second capture (P8-03, ADR-0069). ${PROTECTED_NOTE}`,
    responses: { 201: one('The new capture.'), 400: invalid, 409: conflict },
  })
  @Idempotent()
  @Post()
  create(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(captureCreateBodySchema)) body: CaptureCreateRequest,
  ): Promise<Capture> {
    return mapped(() => this.captures.create(user.userId, body));
  }

  @ApiDoc({
    operationId: 'getCapture',
    summary: 'One capture',
    description: `A capture with its text. ${PROTECTED_NOTE}`,
    responses: { 200: one('The capture.'), 404: notFound },
  })
  @Get(':captureId')
  get(@CurrentUser() user: RequestPrincipal, @captureId() id: string): Promise<Capture> {
    return mapped(() => this.captures.get(user.userId, id));
  }

  @ApiDoc({
    operationId: 'updateCapture',
    summary: 'Edit a capture',
    description: `Edits the text of a capture in the inbox (409 \`CONFLICT\` \`not_in_inbox\` otherwise). ${PROTECTED_NOTE}`,
    responses: { 200: one('The capture.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @Patch(':captureId')
  update(
    @CurrentUser() user: RequestPrincipal,
    @captureId() id: string,
    @Body(new ZodValidationPipe(captureUpdateBodySchema)) body: CaptureUpdateRequest,
  ): Promise<Capture> {
    return mapped(() => this.captures.update(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'convertCapture',
    summary: 'Make a task or a journal entry',
    description: `Turns a capture in the inbox into a task or a journal entry and marks it \`converted\`, in one transaction. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'Converted.', schema: captureConversionSchema },
      400: invalid,
      404: notFound,
      409: conflict,
    },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':captureId/convert')
  convert(
    @CurrentUser() user: RequestPrincipal,
    @captureId() id: string,
    @Body(new ZodValidationPipe(captureConvertBodySchema)) body: CaptureConvertRequest,
  ): Promise<CaptureConversion> {
    return mapped(() => this.captures.convert(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'discardCapture',
    summary: 'Discard a capture',
    description: `Moves a capture out of the inbox (kept and restorable until deleted). ${PROTECTED_NOTE}`,
    responses: { 200: one('The capture.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':captureId/discard')
  discard(
    @CurrentUser() user: RequestPrincipal,
    @captureId() id: string,
    @Body(new ZodValidationPipe(captureVersionBodyParamsSchema)) body: CaptureVersionBody,
  ): Promise<Capture> {
    return mapped(() => this.captures.discard(user.userId, id, body.expectedVersion));
  }

  @ApiDoc({
    operationId: 'restoreCapture',
    summary: 'Restore a discarded capture',
    description: `Puts a discarded capture back in the inbox (undo). ${PROTECTED_NOTE}`,
    responses: { 200: one('The capture.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':captureId/restore')
  restore(
    @CurrentUser() user: RequestPrincipal,
    @captureId() id: string,
    @Body(new ZodValidationPipe(captureVersionBodyParamsSchema)) body: CaptureVersionBody,
  ): Promise<Capture> {
    return mapped(() => this.captures.restore(user.userId, id, body.expectedVersion));
  }

  @ApiDoc({
    operationId: 'deleteCapture',
    summary: 'Delete a capture',
    description:
      'Deletes a capture for good (the task or entry it became stays). `?expectedVersion=` ' +
      `(optional): 409 \`VERSION_CONFLICT\` if it changed meanwhile. ${PROTECTED_NOTE}`,
    responses: { 204: { description: 'Deleted.' }, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':captureId')
  async remove(
    @CurrentUser() user: RequestPrincipal,
    @captureId() id: string,
    @Query(new ZodValidationPipe(captureExpectedVersionParamsSchema))
    query: CaptureExpectedVersionQuery,
  ): Promise<void> {
    await mapped(() => this.captures.remove(user.userId, id, query.expectedVersion));
  }
}
