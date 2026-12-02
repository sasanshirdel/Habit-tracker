/**
 * Public surface of the reviews feature module (ADR-0006: other code imports only this file).
 *
 * P4-09 (ADR-0047): daily and weekly reviews; `ReviewsService` and routes under `/reviews`, and
 * the `reviews` export section. P6-06 (ADR-0060): generated weekly and monthly reviews —
 * `GeneratedReviewsService`, `/reviews/generated`, the hourly `reviews.generate` job
 * (`ReviewsJobsModule`, `REVIEW_SCHEDULES`).
 */
export {
  ReviewNotFoundError,
  ReviewsService,
  ReviewWriteError,
  toReview,
  type ReviewWriteErrorCode,
} from './reviews.service.js';
export { ReviewsDataExportContributor } from './reviews-data-export.contributor.js';
export { ReviewsJobsModule, ReviewsModule } from './reviews.module.js';
export {
  GENERATED_REVIEW_JOB_POLICY,
  REVIEW_SCHEDULES,
  REVIEWS_GENERATE_JOB,
  REVIEWS_GENERATE_SCHEDULE,
  ReviewsGenerateHandler,
} from './generated-reviews-jobs.js';
export { GENERATED_REVIEW_POLICY, GeneratedReviewsService } from './generated-reviews.service.js';
