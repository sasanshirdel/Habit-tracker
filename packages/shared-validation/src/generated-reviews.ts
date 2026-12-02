import { z } from 'zod';

/**
 * Input rules of generated reviews (backlog P6-06, ADR-0060), shared by the API and the web app.
 * The value lists repeat `@habit/shared-types` (a test in the API keeps them equal).
 */
export const GENERATED_REVIEW_KIND_VALUES = ['weekly', 'monthly'] as const;
export const GENERATED_REVIEW_VALIDATION_LIMITS = { listDefault: 12, listMax: 52 } as const;

export const generatedReviewKindSchema = z.enum(GENERATED_REVIEW_KIND_VALUES);

/** `GET /reviews/generated?kind&limit`: newest period first. */
export const generatedReviewListQuerySchema = z.strictObject({
  kind: generatedReviewKindSchema.optional(),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(GENERATED_REVIEW_VALIDATION_LIMITS.listMax)
    .default(GENERATED_REVIEW_VALIDATION_LIMITS.listDefault),
});
export type GeneratedReviewListQuery = z.output<typeof generatedReviewListQuerySchema>;
