import { z } from 'zod';
import { multiLineText } from './habits.js';
import { paginationQuerySchema } from './pagination.js';

/**
 * Input rules of the recommendation lifecycle (backlog P6-04, ADR-0058), shared by the API and the
 * web feedback dialog. The values repeat `@habit/shared-types` (`RECOMMENDATION_STATUSES`,
 * `RECOMMENDATION_FEEDBACK_REASONS`, `RECOMMENDATION_OUTCOMES`, `RECOMMENDATION_LIMITS`); a test
 * in the API keeps them equal. Which move is allowed is the engine's state machine, not these
 * rules: they only check the shape (e.g. that a rejection carries a reason).
 */
export const RECOMMENDATION_VALIDATION_LIMITS = {
  noteMaxLength: 500,
  listDefault: 50,
  listMax: 100,
} as const;

export const RECOMMENDATION_STATUS_VALUES = [
  'detected',
  'presented',
  'accepted',
  'rejected',
  'experimenting',
  'evaluated',
  'archived',
] as const;
export const RECOMMENDATION_FEEDBACK_REASON_VALUES = [
  'not_relevant',
  'already_doing',
  'too_hard',
  'wrong_data',
  'other',
] as const;
export const RECOMMENDATION_OUTCOME_VALUES = ['helped', 'no_change', 'unclear'] as const;

const L = RECOMMENDATION_VALIDATION_LIMITS;

/** The user's feedback: a reason, and an optional note (trimmed; blank → `null`). */
export const recommendationFeedbackSchema = z.strictObject({
  reason: z.enum(RECOMMENDATION_FEEDBACK_REASON_VALUES),
  note: multiLineText(L.noteMaxLength, true)
    .nullable()
    .optional()
    .transform((v) => v ?? null),
});
export type RecommendationFeedbackInput = z.input<typeof recommendationFeedbackSchema>;

/**
 * `POST /recommendations/{id}/transition`: the target state and `expectedVersion` (required).
 * A rejection needs `feedback`; feedback is accepted only with `rejected` or `archived`; an
 * `outcome` only (and always) with `evaluated`. `detected` / `presented` are the sync's moves —
 * accepted here and refused by the state machine (409), so the answer names the allowed moves.
 */
export const recommendationTransitionSchema = z
  .strictObject({
    to: z.enum(RECOMMENDATION_STATUS_VALUES),
    expectedVersion: z.number().int().min(1),
    feedback: recommendationFeedbackSchema.optional(),
    outcome: z.enum(RECOMMENDATION_OUTCOME_VALUES).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.to === 'rejected' && value.feedback === undefined) {
      ctx.addIssue({ code: 'custom', path: ['feedback'], message: 'A rejection needs a reason' });
    }
    if (value.feedback !== undefined && value.to !== 'rejected' && value.to !== 'archived') {
      ctx.addIssue({
        code: 'custom',
        path: ['feedback'],
        message: 'Feedback only with rejected or archived',
      });
    }
    if (value.to === 'evaluated' && value.outcome === undefined) {
      ctx.addIssue({ code: 'custom', path: ['outcome'], message: 'Evaluating needs an outcome' });
    }
    if (value.outcome !== undefined && value.to !== 'evaluated') {
      ctx.addIssue({
        code: 'custom',
        path: ['outcome'],
        message: 'An outcome only with evaluated',
      });
    }
  });
export type RecommendationTransitionInput = z.input<typeof recommendationTransitionSchema>;
export type RecommendationTransitionRequest = z.output<typeof recommendationTransitionSchema>;

/** `?status=a,b` — one or more states, comma-separated (default: `presented`). */
const statusList = z
  .string()
  .max(200)
  .optional()
  .transform((value, ctx) => {
    if (value === undefined || value.trim() === '') return ['presented' as const];
    const parts = [...new Set(value.split(',').map((s) => s.trim()))];
    const parsed = z.array(z.enum(RECOMMENDATION_STATUS_VALUES)).safeParse(parts);
    if (!parsed.success) {
      ctx.addIssue({ code: 'custom', message: 'Unknown status' });
      return z.NEVER;
    }
    return parsed.data;
  });

/** `GET /recommendations?status&limit&cursor`: newest first. */
export const recommendationListQuerySchema = z.strictObject({
  ...paginationQuerySchema.shape,
  limit: z.coerce.number().int().min(1).max(L.listMax).default(L.listDefault),
  status: statusList,
});
export type RecommendationListQuery = z.output<typeof recommendationListQuerySchema>;
