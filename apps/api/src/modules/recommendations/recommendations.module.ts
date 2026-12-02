import { Module } from '@nestjs/common';
import { AnalyticsModule } from '../analytics/index.js';
import { RecommendationsController } from './recommendations.controller.js';
import { RecommendationsDataExportContributor } from './recommendations-data-export.contributor.js';
import { RecommendationService } from './recommendations.service.js';

/**
 * Recommendations feature module (backlog P6-04, ADR-0058): the `recommendations` table, its API
 * under `/recommendations` (list, sync, transition) and the `recommendations` export section.
 * Insights come from the analytics module's `InsightsService` (computed on read, ADR-0057); the
 * state machine is `@habit/habit-engine`'s.
 */
@Module({
  imports: [AnalyticsModule],
  controllers: [RecommendationsController],
  providers: [RecommendationService, RecommendationsDataExportContributor],
})
export class RecommendationsModule {}
