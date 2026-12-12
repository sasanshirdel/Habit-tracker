import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  FOCUS_LIMITS,
  type FocusAnalyticsReport,
  type FocusSessionList,
  type FocusSettings,
  type FocusState,
} from '@habit/shared-types';
import type {
  FocusActionRequest,
  FocusAnalyticsQuery,
  FocusCompleteRequest,
  FocusExtendRequest,
  FocusHistoryQuery,
  FocusSettingsSaveRequest,
  FocusStartRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { toFocusApiError } from './focus-api.errors.js';
import {
  focusActionBodySchema,
  focusAnalyticsParamsSchema,
  focusAnalyticsSchema,
  focusCompleteBodySchema,
  focusConflictErrorSchema,
  focusExtendBodySchema,
  focusHistoryParamsSchema,
  focusNotFoundErrorSchema,
  focusSessionIdParamSchema,
  focusSessionListSchema,
  focusSettingsBodySchema,
  focusSettingsSchema,
  focusStartBodySchema,
  focusStateSchema,
} from './focus.schemas.js';
import { FocusService } from './focus.service.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Another user’s session answers 404 exactly like a missing one.';

const notFound = { description: 'Not one of yours.', schema: focusNotFoundErrorSchema };
const conflict = { description: 'Conflict.', schema: focusConflictErrorSchema };
const invalid = { description: 'Malformed input.', schema: validationFailedErrorSchema };
const state = (description: string) => ({ description, schema: focusStateSchema });

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toFocusApiError(error);
  }
}

const sessionId = () => Param('sessionId', new ZodValidationPipe(focusSessionIdParamSchema));

/**
 * Focus API (backlog P5-01, ADR-0049) under `/api/v1/focus`. No `@Public`, so the global
 * `AuthGuard` requires a session and, for writes, the CSRF token; every query is owner-scoped.
 * Every action answers the whole timer state; the client never sends elapsed time.
 */
@ApiTag('Focus', 'Focus sessions and the Pomodoro timer.')
@RequiresModule('focus')
@Controller('focus')
export class FocusController {
  constructor(private readonly focus: FocusService) {}

  @ApiDoc({
    operationId: 'getFocusSettings',
    summary: 'Your Pomodoro settings',
    description: `Your settings, or the defaults (version 0). ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'The settings.', schema: focusSettingsSchema } },
  })
  @Get('settings')
  getSettings(@CurrentUser() user: RequestPrincipal): Promise<FocusSettings> {
    return mapped(() => this.focus.getSettings(user.userId));
  }

  @ApiDoc({
    operationId: 'putFocusSettings',
    summary: 'Save your Pomodoro settings',
    description: `Replaces your settings. A running segment keeps its plan. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The settings.', schema: focusSettingsSchema },
      400: invalid,
      409: conflict,
    },
  })
  @Put('settings')
  putSettings(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(focusSettingsBodySchema)) body: FocusSettingsSaveRequest,
  ): Promise<FocusSettings> {
    return mapped(() => this.focus.saveSettings(user.userId, body));
  }

  @ApiDoc({
    operationId: 'getFocusState',
    summary: 'The timer now',
    description:
      'The active segment and today’s totals. A segment that ran out while nobody watched is ' +
      'completed at its natural end first (credited its plan, not the overrun) and, when breaks ' +
      `start automatically, its break follows. ${PROTECTED_NOTE}`,
    responses: { 200: state('The timer.') },
  })
  @Get('state')
  getState(@CurrentUser() user: RequestPrincipal): Promise<FocusState> {
    return mapped(() => this.focus.state(user.userId));
  }

  @ApiDoc({
    operationId: 'getFocusAnalytics',
    summary: 'Your focus analytics',
    description:
      'Focus time, blocks, completion rate, planned vs counted minutes, daily and weekly series, ' +
      'target days and streaks, best day, hour-of-day distribution, top tasks and goals, and the ' +
      'change against the equal-length period before (ADR-0050). `range` `7d` (default) / `30d` ' +
      '/ `90d` end today; `custom` takes `from` and `to` (local dates, at most 366 days). Read-only ' +
      `apart from settling a segment that already ran out. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The analytics.', schema: focusAnalyticsSchema },
      400: invalid,
    },
  })
  @Get('analytics')
  analytics(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(focusAnalyticsParamsSchema)) query: FocusAnalyticsQuery,
  ): Promise<FocusAnalyticsReport> {
    return mapped(() => this.focus.analytics(user.userId, query));
  }

  @ApiDoc({
    operationId: 'listFocusSessions',
    summary: 'Your focus history',
    description:
      'Ended segments of `kind` (default `focus`) started between `from` and `to` (local dates, ' +
      'default the last 30 days, at most 366), newest first, with the range totals. ' +
      `\`limit\` 1..${FOCUS_LIMITS.historyMax} (default ${FOCUS_LIMITS.historyDefault}), \`cursor\` from \`nextCursor\`. ${PROTECTED_NOTE}`,
    responses: {
      200: { description: 'The history.', schema: focusSessionListSchema },
      400: invalid,
    },
  })
  @Get('sessions')
  history(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(focusHistoryParamsSchema)) query: FocusHistoryQuery,
  ): Promise<FocusSessionList> {
    return mapped(() => this.focus.history(user.userId, query));
  }

  @ApiDoc({
    operationId: 'startFocusSession',
    summary: 'Start a focus block or a break',
    description: `Starts a segment now. ${PROTECTED_NOTE}`,
    responses: { 201: state('The timer.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @Post('sessions')
  start(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(focusStartBodySchema)) body: FocusStartRequest,
  ): Promise<FocusState> {
    return mapped(() => this.focus.start(user.userId, body));
  }

  @ApiDoc({
    operationId: 'pauseFocusSession',
    summary: 'Pause',
    description: `Pauses the active segment (counts an interruption). ${PROTECTED_NOTE}`,
    responses: { 200: state('The timer.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post('sessions/:sessionId/pause')
  pause(
    @CurrentUser() user: RequestPrincipal,
    @sessionId() id: string,
    @Body(new ZodValidationPipe(focusActionBodySchema)) body: FocusActionRequest,
  ): Promise<FocusState> {
    return mapped(() => this.focus.act(user.userId, id, { type: 'pause' }, body));
  }

  @ApiDoc({
    operationId: 'resumeFocusSession',
    summary: 'Resume',
    description: `Resumes a paused segment. ${PROTECTED_NOTE}`,
    responses: { 200: state('The timer.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post('sessions/:sessionId/resume')
  resume(
    @CurrentUser() user: RequestPrincipal,
    @sessionId() id: string,
    @Body(new ZodValidationPipe(focusActionBodySchema)) body: FocusActionRequest,
  ): Promise<FocusState> {
    return mapped(() => this.focus.act(user.userId, id, { type: 'resume' }, body));
  }

  @ApiDoc({
    operationId: 'extendFocusSession',
    summary: 'Extend',
    description: `Adds minutes to the active segment’s plan. ${PROTECTED_NOTE}`,
    responses: { 200: state('The timer.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post('sessions/:sessionId/extend')
  extend(
    @CurrentUser() user: RequestPrincipal,
    @sessionId() id: string,
    @Body(new ZodValidationPipe(focusExtendBodySchema)) body: FocusExtendRequest,
  ): Promise<FocusState> {
    return mapped(() =>
      this.focus.act(user.userId, id, { type: 'extend', minutes: body.minutes }, body),
    );
  }

  @ApiDoc({
    operationId: 'completeFocusSession',
    summary: 'Finish (or skip a break)',
    description:
      'Ends the active segment now as completed. After a focus block, the break starts when ' +
      `breaks start automatically. ${PROTECTED_NOTE}`,
    responses: { 200: state('The timer.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post('sessions/:sessionId/complete')
  complete(
    @CurrentUser() user: RequestPrincipal,
    @sessionId() id: string,
    @Body(new ZodValidationPipe(focusCompleteBodySchema)) body: FocusCompleteRequest,
  ): Promise<FocusState> {
    return mapped(() => this.focus.act(user.userId, id, { type: 'complete' }, body));
  }

  @ApiDoc({
    operationId: 'abandonFocusSession',
    summary: 'Abandon',
    description:
      'Ends the active segment now as abandoned; its time stays in the history but not in your ' +
      `totals. ${PROTECTED_NOTE}`,
    responses: { 200: state('The timer.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post('sessions/:sessionId/abandon')
  abandon(
    @CurrentUser() user: RequestPrincipal,
    @sessionId() id: string,
    @Body(new ZodValidationPipe(focusActionBodySchema)) body: FocusActionRequest,
  ): Promise<FocusState> {
    return mapped(() => this.focus.act(user.userId, id, { type: 'abandon' }, body));
  }
}
