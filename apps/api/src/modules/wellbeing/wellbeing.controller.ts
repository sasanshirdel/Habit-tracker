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
  Put,
  Query,
} from '@nestjs/common';
import type {
  MoodRecord,
  MoodRecordList,
  WellbeingSettings,
  WellbeingSummary,
} from '@habit/shared-types';
import type {
  MoodRecordCreateRequest,
  MoodRecordUpdateRequest,
  WellbeingRangeQuery,
  WellbeingSettingsSaveRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { toWellbeingApiError } from './wellbeing-api.errors.js';
import {
  moodRecordCreateBodySchema,
  moodRecordIdParamSchema,
  moodRecordListSchema,
  moodRecordSchema,
  moodRecordUpdateBodySchema,
  wellbeingBulkDeleteSchema,
  wellbeingConflictErrorSchema,
  wellbeingDisabledErrorSchema,
  wellbeingNotFoundErrorSchema,
  wellbeingRangeParamsSchema,
  wellbeingSettingsBodySchema,
  wellbeingSettingsSchema,
  wellbeingSummarySchema,
} from './wellbeing.schemas.js';
import { WellbeingService } from './wellbeing.service.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Sensitive: another user’s check-in answers 404 exactly like a missing one, and ' +
  'values and notes are never logged.';
const GATED_NOTE = `403 \`FORBIDDEN\` (\`details.reason\` \`wellbeing_disabled\`) until you opt in. ${PROTECTED_NOTE}`;

const notFound = { description: 'Not one of yours.', schema: wellbeingNotFoundErrorSchema };
const disabled = { description: 'Not opted in.', schema: wellbeingDisabledErrorSchema };
const invalid = { description: 'Malformed input.', schema: validationFailedErrorSchema };
const one = (description: string) => ({ description, schema: moodRecordSchema });

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toWellbeingApiError(error);
  }
}

const recordId = () => Param('recordId', new ZodValidationPipe(moodRecordIdParamSchema));

/**
 * Wellbeing API (backlog P5-05, ADR-0053) under `/api/v1/wellbeing`. No `@Public`, so the global
 * `AuthGuard` requires a session and, for writes, the CSRF token; every query is owner-scoped.
 */
@ApiTag('Wellbeing', 'Optional, off-by-default mood, energy and stress check-ins.')
@RequiresModule('wellbeing')
@Controller('wellbeing')
export class WellbeingController {
  constructor(private readonly wellbeing: WellbeingService) {}

  @ApiDoc({
    operationId: 'getWellbeingSettings',
    summary: 'Wellbeing opt-in',
    description: `Whether you opted in, when you consented, and how many check-ins you keep. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'The settings.', schema: wellbeingSettingsSchema } },
  })
  @Get('settings')
  settings(@CurrentUser() user: RequestPrincipal): Promise<WellbeingSettings> {
    return mapped(() => this.wellbeing.settings(user.userId));
  }

  @ApiDoc({
    operationId: 'saveWellbeingSettings',
    summary: 'Opt in or out',
    description: `Opting in needs \`consent: true\` and records the consent time. Opting out keeps your check-ins unless \`deleteData: true\`. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The settings.', schema: wellbeingSettingsSchema },
      400: invalid,
    },
  })
  @Put('settings')
  saveSettings(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(wellbeingSettingsBodySchema)) body: WellbeingSettingsSaveRequest,
  ): Promise<WellbeingSettings> {
    return mapped(() => this.wellbeing.saveSettings(user.userId, body));
  }

  @ApiDoc({
    operationId: 'listMoodRecords',
    summary: 'Your check-ins',
    description: `Check-ins whose local date is from \`from\` to \`to\` (default: the last 30 days to today; at most 366 days), newest first. ${GATED_NOTE}`,
    responses: {
      200: { description: 'The check-ins.', schema: moodRecordListSchema },
      400: invalid,
      403: disabled,
    },
  })
  @Get('records')
  list(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(wellbeingRangeParamsSchema)) query: WellbeingRangeQuery,
  ): Promise<MoodRecordList> {
    return mapped(() => this.wellbeing.list(user.userId, query));
  }

  @ApiDoc({
    operationId: 'createMoodRecord',
    summary: 'Check in',
    description: `Records how you feel. ${GATED_NOTE}`,
    responses: {
      201: one('The new check-in.'),
      400: invalid,
      403: disabled,
      409: { description: 'Daily limit.', schema: wellbeingConflictErrorSchema },
    },
  })
  @Post('records')
  create(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(moodRecordCreateBodySchema)) body: MoodRecordCreateRequest,
  ): Promise<MoodRecord> {
    return mapped(() => this.wellbeing.create(user.userId, body));
  }

  @ApiDoc({
    operationId: 'deleteAllMoodRecords',
    summary: 'Delete every check-in',
    description: `Deletes all your check-ins for good; works whether tracking is on or off. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'How many were deleted.', schema: wellbeingBulkDeleteSchema },
    },
  })
  @Delete('records')
  removeAll(@CurrentUser() user: RequestPrincipal): Promise<{ deleted: number }> {
    return mapped(() => this.wellbeing.removeAll(user.userId));
  }

  @ApiDoc({
    operationId: 'updateMoodRecord',
    summary: 'Edit a check-in',
    description: `Edits a check-in (its time and date stay). ${GATED_NOTE}`,
    responses: { 200: one('The check-in.'), 400: invalid, 403: disabled, 404: notFound },
  })
  @Patch('records/:recordId')
  update(
    @CurrentUser() user: RequestPrincipal,
    @recordId() id: string,
    @Body(new ZodValidationPipe(moodRecordUpdateBodySchema)) body: MoodRecordUpdateRequest,
  ): Promise<MoodRecord> {
    return mapped(() => this.wellbeing.update(user.userId, id, body));
  }

  @ApiDoc({
    operationId: 'deleteMoodRecord',
    summary: 'Delete a check-in',
    description: `Deletes one check-in for good; works whether tracking is on or off. ${PROTECTED_NOTE}`,
    responses: { 204: { description: 'Deleted.' }, 404: notFound },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('records/:recordId')
  async remove(@CurrentUser() user: RequestPrincipal, @recordId() id: string): Promise<void> {
    await mapped(() => this.wellbeing.remove(user.userId, id));
  }

  @ApiDoc({
    operationId: 'getWellbeingSummary',
    summary: 'Daily averages',
    description: `The average of each metric per local day from \`from\` to \`to\` (default: the last 30 days; at most 366 days). ${GATED_NOTE}`,
    responses: {
      200: { description: 'The summary.', schema: wellbeingSummarySchema },
      400: invalid,
      403: disabled,
    },
  })
  @Get('summary')
  summary(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(wellbeingRangeParamsSchema)) query: WellbeingRangeQuery,
  ): Promise<WellbeingSummary> {
    return mapped(() => this.wellbeing.summary(user.userId, query));
  }
}
