import { z } from 'zod';
import { habitDateSchema, multiLineText } from './habits.js';

/**
 * Input rules of reviews (backlog P4-09, ADR-0047), shared by the API and the web flow. The value
 * lists repeat `@habit/shared-types` (a test in the API keeps them equal).
 */
export const REVIEW_KIND_VALUES = ['daily', 'weekly'] as const;
export const REVIEW_VALIDATION_LIMITS = {
  answerMaxLength: 2000,
  ratingMin: 1,
  ratingMax: 5,
  listDefault: 20,
  listMax: 50,
} as const;

export const reviewKindSchema = z.enum(REVIEW_KIND_VALUES);
/** One reflection answer: up to 2000 characters, blank = `null`. */
export const reviewAnswerSchema = multiLineText(REVIEW_VALIDATION_LIMITS.answerMaxLength, true)
  .nullable()
  .transform((v) => v ?? null);
export const reviewRatingSchema = z
  .number()
  .int()
  .min(REVIEW_VALIDATION_LIMITS.ratingMin)
  .max(REVIEW_VALIDATION_LIMITS.ratingMax)
  .nullable();

/** `GET /reviews/preview?kind&date`: `date` defaults to today in the profile time zone. */
export const reviewPreviewQuerySchema = z.strictObject({
  kind: reviewKindSchema,
  date: habitDateSchema.optional(),
});
export type ReviewPreviewQuery = z.output<typeof reviewPreviewQuerySchema>;

/** `GET /reviews?kind&before&limit`: newest period first; `before` = a period start to page from. */
export const reviewListQuerySchema = z.strictObject({
  kind: reviewKindSchema.optional(),
  before: habitDateSchema.optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(REVIEW_VALIDATION_LIMITS.listMax)
    .default(REVIEW_VALIDATION_LIMITS.listDefault),
});
export type ReviewListQuery = z.output<typeof reviewListQuerySchema>;

/**
 * `PUT /reviews`: saves the review of the period containing `date` — creates the draft on first
 * save, then edits it (also after completion: answers and rating stay editable, the metrics stay
 * frozen). Omitted answers keep their value. `expectedVersion` (optional) refuses a stale save.
 */
export const reviewSaveSchema = z.strictObject({
  kind: reviewKindSchema,
  date: habitDateSchema,
  wentWell: reviewAnswerSchema.optional(),
  wentBadly: reviewAnswerSchema.optional(),
  lessons: reviewAnswerSchema.optional(),
  nextFocus: reviewAnswerSchema.optional(),
  rating: reviewRatingSchema.optional(),
  expectedVersion: z.number().int().min(1).optional(),
});
export type ReviewSaveInput = z.input<typeof reviewSaveSchema>;
export type ReviewSaveRequest = z.output<typeof reviewSaveSchema>;

/** `POST /reviews/{id}/complete` body. */
export const reviewCompleteSchema = z.strictObject({
  expectedVersion: z.number().int().min(1).optional(),
});
export type ReviewCompleteRequest = z.output<typeof reviewCompleteSchema>;

/** `?expectedVersion=` of a review delete. */
export const reviewExpectedVersionQuerySchema = z.strictObject({
  expectedVersion: z.coerce.number().int().min(1).optional(),
});
export type ReviewExpectedVersionQuery = z.output<typeof reviewExpectedVersionQuerySchema>;
