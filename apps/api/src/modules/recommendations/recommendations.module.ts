import { Module } from '@nestjs/common';
import { AnalyticsModule } from '../analytics/index.js';
import { ExperimentsAdvanceHandler } from './experiments-jobs.js';
import { ExperimentsController } from './experiments.controller.js';
import { ExperimentService } from './experiments.service.js';
import { RecommendationsController } from './recommendations.controller.js';
import { RecommendationsDataExportContributor } from './recommendations-data-export.contributor.js';
import { RecommendationService } from './recommendations.service.js';

/**
 * Recommendations feature module (backlog P6-04, ADR-0058): the `recommendations` table, its API
 * under `/recommendations` (list, sync, transition) and the `recommendations` export section.
 * Insights come from the analytics module's `InsightsService` (computed on read, ADR-0057); the
 * state machine is `@habit/habit-engine`'s. P6-05 (ADR-0059): the `experiments` table and its API
 * under `/experiments` — an experiment moves the recommendation it was started from.
 */
@Module({
  imports: [AnalyticsModule],
  controllers: [RecommendationsController, ExperimentsController],
  providers: [RecommendationService, ExperimentService, RecommendationsDataExportContributor],
})
export class RecommendationsModule {}

/** Worker-side part: the hourly experiments job (registered by `WorkerModule`). */
@Module({
  providers: [ExperimentService, ExperimentsAdvanceHandler],
  exports: [ExperimentsAdvanceHandler],
})
export class RecommendationsJobsModule {}
