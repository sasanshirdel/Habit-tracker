import { Controller, Get } from '@nestjs/common';
import type { InsightsResponse } from '@habit/shared-types';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ApiDoc, ApiTag } from '../../openapi/index.js';
import { insightsSchema } from './insights.schemas.js';
import { InsightsService } from './insights.service.js';
import { RequiresModule } from '../../common/system/index.js';

/**
 * Insights API (backlog P6-03, ADR-0057) under `/api/v1/insights`. No `@Public`, so the global
 * `AuthGuard` requires a session; insights are computed on read from the caller's own rows.
 */
@ApiTag('Insights', 'Evidence-backed observations about your habits and tasks.')
@RequiresModule('insights')
@Controller('insights')
export class InsightsController {
  constructor(private readonly insights: InsightsService) {}

  @ApiDoc({
    operationId: 'listInsights',
    summary: 'Your current insights',
    description:
      'Rule-based observations (high / low habit completion, the overall completion trend, a ' +
      'weekday below the others, task overload), each with its registry metric, evidence ' +
      '(numbers, sample size, range and comparison), confidence (low / medium / high from ' +
      'documented minimum-data thresholds — nothing below the minimum), a suggested action and ' +
      'a success measure, as message keys with numeric parameters. Ranges are whole weeks that ' +
      'ended before today. Computed for this read, never stored; at most 20, highest confidence ' +
      'first. Your own data only; signed in; rate-limit class `default`.',
    responses: { 200: { description: 'Your insights.', schema: insightsSchema } },
  })
  @Get()
  list(@CurrentUser() user: RequestPrincipal): Promise<InsightsResponse> {
    return this.insights.list(user.userId);
  }
}
