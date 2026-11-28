import { Controller, Get, HttpStatus, Param, Query } from '@nestjs/common';
import type { HabitMetrics } from '@habit/shared-types';
import type { HabitMetricsQuery } from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ApiException } from '../../common/errors/api-exception.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { habitIdParamSchema, habitNotFoundErrorSchema } from './habit-check-in.schemas.js';
import { habitMetricsResponseSchema, metricsQuerySchema } from './habit-metrics.schemas.js';
import { HabitMetricsService } from './habit-metrics.service.js';
import { HabitNotFoundError } from './habit-schedule.service.js';

/**
 * Streaks and consistency of one habit (backlog P3-05, ADR-0034) under
 * `/api/v1/habits/{habitId}/metrics`. No `@Public`, so the global `AuthGuard` requires a
 * session (a GET needs no CSRF token); rate-limit class `default`; owner-scoped (another user's
 * habit → 404 like a missing one).
 */
@ApiTag('Habit metrics', 'Streaks, completion rate and weekly/monthly consistency of a habit.')
@Controller('habits/:habitId')
export class HabitMetricsController {
  constructor(private readonly metricsService: HabitMetricsService) {}

  @ApiDoc({
    operationId: 'getHabitMetrics',
    summary: 'Streaks and consistency of a habit',
    description:
      'Current and longest streak (over at most the last five years), the streaks overlapping ' +
      'the window, the completion rate of the window and its weekly and monthly consistency, ' +
      'judged as of your today in your profile time zone. Streaks count scheduled days, or ' +
      'weeks/months for "N times per period" habits; skipped, paused, unscheduled and ' +
      'still-open days (today, or within grace days) neither break nor extend a streak. Weeks ' +
      'follow your week start and months your calendar. Archived habits can be read. Signed ' +
      'in only. Rate-limit class `default` (per user). Another user’s habit answers 404 ' +
      'exactly like a missing one.',
    responses: {
      200: { description: 'The habit’s metrics.', schema: habitMetricsResponseSchema },
      400: { description: 'Malformed window.', schema: validationFailedErrorSchema },
      404: { description: 'No such habit of yours.', schema: habitNotFoundErrorSchema },
    },
  })
  @Get('metrics')
  async metrics(
    @CurrentUser() user: RequestPrincipal,
    @Param('habitId', new ZodValidationPipe(habitIdParamSchema)) habitId: string,
    @Query(new ZodValidationPipe(metricsQuerySchema)) query: HabitMetricsQuery,
  ): Promise<HabitMetrics> {
    try {
      return await this.metricsService.metrics(user.userId, habitId, query);
    } catch (error) {
      if (error instanceof HabitNotFoundError) {
        throw new ApiException(HttpStatus.NOT_FOUND, 'NOT_FOUND', 'Habit not found.');
      }
      throw error;
    }
  }
}
