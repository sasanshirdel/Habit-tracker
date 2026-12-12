import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  REVIEW_LIMITS,
  type Review,
  type ReviewList,
  type ReviewPreview,
} from '@habit/shared-types';
import type {
  ReviewCompleteRequest,
  ReviewExpectedVersionQuery,
  ReviewListQuery,
  ReviewPreviewQuery,
  ReviewSaveRequest,
} from '@habit/shared-validation';
import { CurrentUser, type RequestPrincipal } from '../../common/auth/index.js';
import { ZodValidationPipe } from '../../common/validation/zod-validation.pipe.js';
import { ApiDoc, ApiTag, validationFailedErrorSchema } from '../../openapi/index.js';
import { toReviewApiError } from './reviews-api.errors.js';
import {
  reviewCompleteBodySchema,
  reviewConflictErrorSchema,
  reviewExpectedVersionParamsSchema,
  reviewIdParamSchema,
  reviewListParamsSchema,
  reviewListSchema,
  reviewNotFoundErrorSchema,
  reviewPreviewParamsSchema,
  reviewPreviewSchema,
  reviewSaveBodySchema,
  reviewSchema,
} from './reviews.schemas.js';
import { ReviewsService } from './reviews.service.js';
import { RequiresModule } from '../../common/system/index.js';

const PROTECTED_NOTE =
  'Signed in only; writes also need the CSRF token (ADR-0019). Rate-limit class `default` ' +
  '(per user). Another user’s review answers 404 exactly like a missing one.';

const notFound = { description: 'No such review of yours.', schema: reviewNotFoundErrorSchema };
const conflict = { description: 'Conflict.', schema: reviewConflictErrorSchema };
const invalid = { description: 'Malformed input.', schema: validationFailedErrorSchema };
const one = (description: string) => ({ description, schema: reviewSchema });

async function mapped<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    throw toReviewApiError(error);
  }
}

const reviewId = () => Param('reviewId', new ZodValidationPipe(reviewIdParamSchema));

/**
 * Reviews API (backlog P4-09, ADR-0047) under `/api/v1/reviews`. No `@Public`, so the global
 * `AuthGuard` requires a session and, for writes, the CSRF token; every query is owner-scoped.
 */
@ApiTag('Reviews', 'Daily and weekly reviews: planned versus actual, and your reflections.')
@RequiresModule('reviews')
@Controller('reviews')
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @ApiDoc({
    operationId: 'previewReview',
    summary: 'The metrics of a day or week',
    description:
      'The period of `kind` containing `date` (default today in your time zone; a week starts on ' +
      'your week start), its live planned-versus-actual metrics, and your review of it if you ' +
      `have one. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'The preview.', schema: reviewPreviewSchema }, 400: invalid },
  })
  @Get('preview')
  preview(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(reviewPreviewParamsSchema)) query: ReviewPreviewQuery,
  ): Promise<ReviewPreview> {
    return mapped(() => this.reviews.preview(user.userId, query));
  }

  @ApiDoc({
    operationId: 'listReviews',
    summary: 'Your reviews',
    description:
      'Newest period first, optionally one `kind`; `before` (a period start) pages back, ' +
      `\`limit\` 1..${REVIEW_LIMITS.listMax} (default ${REVIEW_LIMITS.listDefault}). Drafts carry ` +
      `no metrics here. ${PROTECTED_NOTE}`,
    responses: { 200: { description: 'The reviews.', schema: reviewListSchema }, 400: invalid },
  })
  @Get()
  list(
    @CurrentUser() user: RequestPrincipal,
    @Query(new ZodValidationPipe(reviewListParamsSchema)) query: ReviewListQuery,
  ): Promise<ReviewList> {
    return mapped(() => this.reviews.list(user.userId, query));
  }

  @ApiDoc({
    operationId: 'saveReview',
    summary: 'Save a review',
    description: `Creates or edits your review of a period (autosave). ${PROTECTED_NOTE}`,
    responses: { 200: one('The review.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @Put()
  async save(
    @CurrentUser() user: RequestPrincipal,
    @Body(new ZodValidationPipe(reviewSaveBodySchema)) body: ReviewSaveRequest,
  ): Promise<Review> {
    return (await mapped(() => this.reviews.save(user.userId, body))).review;
  }

  @ApiDoc({
    operationId: 'getReview',
    summary: 'One review',
    description: `A review with its metrics (a draft’s are live). ${PROTECTED_NOTE}`,
    responses: { 200: one('The review.'), 404: notFound },
  })
  @Get(':reviewId')
  get(@CurrentUser() user: RequestPrincipal, @reviewId() id: string): Promise<Review> {
    return mapped(() => this.reviews.get(user.userId, id));
  }

  @ApiDoc({
    operationId: 'completeReview',
    summary: 'Complete a review',
    description: `Completes a review and freezes its metrics. ${PROTECTED_NOTE}`,
    responses: { 200: one('The completed review.'), 400: invalid, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.OK)
  @Post(':reviewId/complete')
  complete(
    @CurrentUser() user: RequestPrincipal,
    @reviewId() id: string,
    @Body(new ZodValidationPipe(reviewCompleteBodySchema)) body: ReviewCompleteRequest,
  ): Promise<Review> {
    return mapped(() => this.reviews.complete(user.userId, id, body.expectedVersion));
  }

  @ApiDoc({
    operationId: 'deleteReview',
    summary: 'Delete a review',
    description:
      'Deletes a review for good (draft or completed). `?expectedVersion=` (optional): 409 ' +
      `\`VERSION_CONFLICT\` if it changed meanwhile. ${PROTECTED_NOTE}`,
    responses: { 204: { description: 'Deleted.' }, 404: notFound, 409: conflict },
  })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':reviewId')
  async remove(
    @CurrentUser() user: RequestPrincipal,
    @reviewId() id: string,
    @Query(new ZodValidationPipe(reviewExpectedVersionParamsSchema))
    query: ReviewExpectedVersionQuery,
  ): Promise<void> {
    await mapped(() => this.reviews.remove(user.userId, id, query.expectedVersion));
  }
}
