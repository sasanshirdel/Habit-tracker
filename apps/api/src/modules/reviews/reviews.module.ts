import { Module } from '@nestjs/common';
import { ReviewsController } from './reviews.controller.js';
import { ReviewsDataExportContributor } from './reviews-data-export.contributor.js';
import { ReviewsService } from './reviews.service.js';

/**
 * Reviews feature module (backlog P4-09, ADR-0047): the `reviews` table, its API under `/reviews`
 * and the `reviews` export section. Metrics come from the pure engine in `@habit/habit-engine`
 * over the planner and task tables (read only).
 */
@Module({
  controllers: [ReviewsController],
  providers: [ReviewsService, ReviewsDataExportContributor],
  exports: [ReviewsService],
})
export class ReviewsModule {}
