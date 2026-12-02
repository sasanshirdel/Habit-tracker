import { Module } from '@nestjs/common';
import { AnalyticsMaterialiseHandler, AnalyticsRecomputeHandler } from './analytics-jobs.js';
import { AnalyticsController } from './analytics.controller.js';
import { AnalyticsDataExportContributor } from './analytics-data-export.contributor.js';
import { AnalyticsService } from './analytics.service.js';
import { InsightsController } from './insights.controller.js';
import { InsightsService } from './insights.service.js';

/**
 * Analytics feature module (backlog P6-01, ADR-0055): the `analytics_snapshots` table, the read
 * API under `/analytics`, the insights read under `/insights` (P6-03, ADR-0057, computed on read,
 * nothing stored) and the (empty) `analytics` export section. Values come from the pure
 * metric registry in `@habit/habit-engine`; this module only reads the user's rows (habits, goals,
 * tasks, focus — never wellbeing or journal) and stores derived values.
 */
@Module({
  controllers: [AnalyticsController, InsightsController],
  providers: [AnalyticsService, InsightsService, AnalyticsDataExportContributor],
  exports: [AnalyticsService, InsightsService],
})
export class AnalyticsModule {}

/** Worker-side part: nightly materialisation and the stale sweep (registered by `WorkerModule`). */
@Module({
  providers: [AnalyticsService, AnalyticsMaterialiseHandler, AnalyticsRecomputeHandler],
  exports: [AnalyticsMaterialiseHandler, AnalyticsRecomputeHandler],
})
export class AnalyticsJobsModule {}
