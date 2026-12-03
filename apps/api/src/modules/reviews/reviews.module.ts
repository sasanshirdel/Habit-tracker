import { Module } from '@nestjs/common';
import { AnalyticsModule } from '../analytics/index.js';
import { NotificationsCoreModule } from '../notifications/index.js';
import { GeneratedReviewsController } from './generated-reviews.controller.js';
import { ReviewsGenerateHandler } from './generated-reviews-jobs.js';
import { GeneratedReviewsService } from './generated-reviews.service.js';
import { ReviewsController } from './reviews.controller.js';
import { ReviewsDataExportContributor } from './reviews-data-export.contributor.js';
import { ReviewsService } from './reviews.service.js';

/**
 * Reviews feature module (backlog P4-09, ADR-0047): the `reviews` table, its API under `/reviews`
 * and the `reviews` export section. Metrics come from the pure engine in `@habit/habit-engine`
 * over the planner and task tables (read only). P6-06 (ADR-0060): generated weekly and monthly
 * reviews — the `generated_reviews` table, read under `/reviews/generated` (registered first so
 * the path is not read as a review id), built from the analytics module's data loader.
 */
@Module({
  imports: [AnalyticsModule, NotificationsCoreModule],
  controllers: [GeneratedReviewsController, ReviewsController],
  providers: [ReviewsService, GeneratedReviewsService, ReviewsDataExportContributor],
  exports: [ReviewsService],
})
export class ReviewsModule {}

/** Worker-side part: the hourly generation job (registered by `WorkerModule`). */
@Module({
  // P8-04 (ADR-0070): a generated review raises a `reports` notification.
  imports: [NotificationsCoreModule],
  providers: [GeneratedReviewsService, ReviewsGenerateHandler],
  exports: [ReviewsGenerateHandler],
})
export class ReviewsJobsModule {}
