import { z } from 'zod';
import { singleLineText } from './habits.js';
import { localDateSchema } from './local-date.js';

/**
 * Input rules of AI goal breakdown and weekly planning (backlog P7-06, ADR-0066). The limits
 * repeat `@habit/shared-types` `AI_PLANNING_LIMITS` (a test in the API keeps them equal).
 */
export const AI_PLANNING_VALIDATION_LIMITS = {
  titleMaxLength: 120,
  applyItemsMax: 50,
} as const;

const L = AI_PLANNING_VALIDATION_LIMITS;
const locale = z.enum(['en', 'fa']).meta({ description: 'Language of the AI text (default en).' });

/** `POST /ai/goals/{goalId}/breakdown`. */
export const aiGoalBreakdownRequestSchema = z.strictObject({
  locale: locale.default('en'),
  requestId: z.uuid().optional(),
});
export type AiGoalBreakdownInput = z.input<typeof aiGoalBreakdownRequestSchema>;
export type AiGoalBreakdownRequest = z.output<typeof aiGoalBreakdownRequestSchema>;

/** `POST /ai/planning/week`: any date of the week to plan (default: today). */
export const aiWeekPlanRequestSchema = z.strictObject({
  date: localDateSchema.optional(),
  locale: locale.default('en'),
  requestId: z.uuid().optional(),
});
export type AiWeekPlanInput = z.input<typeof aiWeekPlanRequestSchema>;
export type AiWeekPlanRequest = z.output<typeof aiWeekPlanRequestSchema>;

/**
 * `POST /ai/plan-drafts/{draftId}/apply`: the items the user kept, by key, with optional edits —
 * a new `title` (milestones and tasks) and `date` (a milestone's target or a task's due date;
 * `null` clears it). Blocks of a weekly plan take no edits. Unlisted items are not created.
 */
export const aiPlanApplyRequestSchema = z.strictObject({
  items: z
    .array(
      z.strictObject({
        key: z.string().regex(/^(?:m[1-9]\d?(?:\.t[1-9]\d?)?|b[1-9]\d?)$/),
        title: singleLineText(L.titleMaxLength).optional(),
        date: localDateSchema.nullable().optional(),
      }),
    )
    .min(1)
    .max(L.applyItemsMax)
    .refine((items) => new Set(items.map((i) => i.key)).size === items.length, {
      message: 'Each item at most once',
    }),
});
export type AiPlanApplyInput = z.input<typeof aiPlanApplyRequestSchema>;
export type AiPlanApplyRequest = z.output<typeof aiPlanApplyRequestSchema>;
