/**
 * Public surface of the reviews feature module (ADR-0006: other code imports only this file).
 *
 * P4-09 (ADR-0047): daily and weekly reviews; `ReviewsService` and routes under `/reviews`, and
 * the `reviews` export section.
 */
export {
  ReviewNotFoundError,
  ReviewsService,
  ReviewWriteError,
  toReview,
  type ReviewWriteErrorCode,
} from './reviews.service.js';
export { ReviewsDataExportContributor } from './reviews-data-export.contributor.js';
export { ReviewsModule } from './reviews.module.js';
