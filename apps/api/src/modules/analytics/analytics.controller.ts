import { Controller, Get, Query } from '@nestjs/common';
import type { AnalyticsDefinitionsResponse, AnalyticsMetricsResponse } from '@habit/shared-types';
import type { AnalyticsMetricsQuery } from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import {
  analyticsDefinitionsSchema,
  analyticsMetricsParamsSchema,
  analyticsMetricsSchema,
} from './analytics.schemas.js';
import { AnalyticsService } from './analytics.service.js';
import { RequiresModule } from '../../common/system/index.js';

/**
 * Analytics API (backlog P6-01, ADR-0055) under `/api/v1/analytics`. No `@Public`, so the global
 * `AuthGuard` requires a session; every value is computed from the caller's own rows only.
 */
@ApiTag('Analytics', 'Metric definitions and per-period metric values.')
@RequiresModule('insights')
@Controller('analytics')
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @ApiDoc({
    operationId: 'listAnalyticsDefinitions',
    summary: 'Metric definitions',
    description:
      'Every metric of the registry: id, family, version, unit, granularities, label key and the ' +
      'written definition (docs/metrics.md §7). Signed in only; rate-limit class `default`.',
    responses: { 200: { description: 'The registry.', schema: analyticsDefinitionsSchema } },
  })
  @Get('definitions')
  definitions(): AnalyticsDefinitionsResponse {
    return this.analytics.definitions();
  }

  @ApiDoc({
    operationId: 'getAnalyticsMetrics',
    summary: 'Your metrics per period',
    description:
      'Values of `ids` (comma-separated; default every metric of the granularity) for each ' +
      '`period` (`day`, `week` from your week start, `month` of your calendar; default `week`) ' +
      'that overlaps `from`..`to` (local dates, together, at most 366 days; default the last 30 ' +
      'days / 12 weeks / 12 months to today). Periods after today are left out. Closed periods ' +
      'come from stored snapshots (`source: snapshot`); the running period and any missing, ' +
      'stale or outdated snapshot are computed for this read (`live`). A metric without values ' +
      'at that granularity → 400. Your own data only; signed in; rate-limit class `default`.',
    responses: {
      200: { description: 'The values.', schema: analyticsMetricsSchema },
      400: { description: 'Malformed input.', schema: validationFailedErrorSchema },
    },
  })
  @Get('metrics')
  metrics(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(analyticsMetricsParamsSchema)) query: AnalyticsMetricsQuery,
  ): Promise<AnalyticsMetricsResponse> {
    return this.analytics.metrics(user.userId, query);
  }
}
