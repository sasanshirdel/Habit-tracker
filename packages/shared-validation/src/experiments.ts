import { z } from 'zod';
import { multiLineText } from './habits.js';
import { localDateSchema } from './local-date.js';
import { paginationQuerySchema } from './pagination.js';

/**
 * Input rules of improvement experiments (backlog P6-05, ADR-0059), shared by the API and the web
 * start dialog. The values repeat `@habit/shared-types` (`EXPERIMENT_*`); a test in the API keeps
 * them equal. Which metric goes with which subject, and the success rule's range per metric, are
 * checked here; the dates against the user's today (start at most 90 days back, 30 ahead), the
 * recommendation and the caps are checked by the API.
 */
export const EXPERIMENT_VALIDATION_LIMITS = {
  hypothesisMaxLength: 500,
  changeMaxLength: 500,
  conclusionMaxLength: 1000,
  focusRuleMaxSeconds: 86_400,
  listDefault: 50,
  listMax: 100,
} as const;

export const EXPERIMENT_STATUS_VALUES = ['planned', 'running', 'completed', 'cancelled'] as const;
export const EXPERIMENT_METRIC_ID_VALUES = [
  'habits.completion_rate',
  'habits.weekday_completion',
  'tasks.on_time_rate',
  'focus.time',
] as const;
export const EXPERIMENT_SUBJECT_KIND_VALUES = ['habit', 'habits', 'tasks', 'focus'] as const;
export const EXPERIMENT_DURATION_VALUES = [7, 14, 21, 28] as const;
export const EXPERIMENT_RULE_KIND_VALUES = ['at_least', 'improve_by'] as const;

const L = EXPERIMENT_VALIDATION_LIMITS;

export const experimentSubjectSchema = z.strictObject({
  kind: z.enum(EXPERIMENT_SUBJECT_KIND_VALUES),
  id: z.uuid().nullable().optional(),
  weekday: z.number().int().min(1).max(7).nullable().optional(),
});

export const experimentSuccessRuleSchema = z.strictObject({
  kind: z.enum(EXPERIMENT_RULE_KIND_VALUES),
  value: z.number().finite(),
});

/** The subjects each metric takes. */
const SUBJECT_KINDS_OF: Record<
  (typeof EXPERIMENT_METRIC_ID_VALUES)[number],
  readonly (typeof EXPERIMENT_SUBJECT_KIND_VALUES)[number][]
> = {
  'habits.completion_rate': ['habit', 'habits'],
  'habits.weekday_completion': ['habit'],
  'tasks.on_time_rate': ['tasks'],
  'focus.time': ['focus'],
};

type Plan = {
  metricId?: (typeof EXPERIMENT_METRIC_ID_VALUES)[number];
  subject?: z.output<typeof experimentSubjectSchema>;
  successRule?: z.output<typeof experimentSuccessRuleSchema>;
};

/** Cross-field checks of metric, subject and rule (each only when present). */
function checkPlan(value: Plan, ctx: z.RefinementCtx): void {
  const { metricId, subject, successRule } = value;
  if (metricId !== undefined && subject !== undefined) {
    if (!SUBJECT_KINDS_OF[metricId].includes(subject.kind)) {
      ctx.addIssue({ code: 'custom', path: ['subject', 'kind'], message: 'Wrong subject' });
    }
    const needsWeekday = metricId === 'habits.weekday_completion';
    if (needsWeekday !== (subject.weekday != null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['subject', 'weekday'],
        message: needsWeekday ? 'A weekday is required' : 'No weekday for this metric',
      });
    }
  }
  if (subject !== undefined && (subject.kind === 'habit') !== (subject.id != null)) {
    ctx.addIssue({
      code: 'custom',
      path: ['subject', 'id'],
      message: subject.kind === 'habit' ? 'A habit id is required' : 'No id for this subject',
    });
  }
  if (metricId !== undefined && successRule !== undefined) {
    const max = metricId === 'focus.time' ? L.focusRuleMaxSeconds : 1;
    const min = successRule.kind === 'improve_by' ? (metricId === 'focus.time' ? 1 : 0.01) : 0;
    if (successRule.value < min || successRule.value > max) {
      ctx.addIssue({
        code: 'custom',
        path: ['successRule', 'value'],
        message: `Must be between ${min} and ${max}`,
      });
    }
    if (metricId === 'focus.time' && !Number.isInteger(successRule.value)) {
      ctx.addIssue({
        code: 'custom',
        path: ['successRule', 'value'],
        message: 'Whole seconds per day',
      });
    }
  }
}

/**
 * `POST /experiments`. `recommendationId` (optional) starts it from an accepted recommendation of
 * the caller, which moves to `experimenting`; without it the experiment stands alone.
 */
export const experimentCreateSchema = z
  .strictObject({
    recommendationId: z.uuid().nullable().optional(),
    hypothesis: multiLineText(L.hypothesisMaxLength, false),
    change: multiLineText(L.changeMaxLength, false),
    metricId: z.enum(EXPERIMENT_METRIC_ID_VALUES),
    subject: experimentSubjectSchema,
    startDate: localDateSchema,
    durationDays: z.union(EXPERIMENT_DURATION_VALUES.map((d) => z.literal(d))),
    successRule: experimentSuccessRuleSchema,
  })
  .superRefine(checkPlan);
export type ExperimentCreateInput = z.input<typeof experimentCreateSchema>;
export type ExperimentCreateRequest = z.output<typeof experimentCreateSchema>;

/**
 * `PATCH /experiments/{id}` (`expectedVersion` required). Hypothesis, change and conclusion any
 * time; start date, duration and success rule only while `planned` (the API answers 409).
 * `conclusion: null` or blank clears it.
 */
export const experimentUpdateSchema = z
  .strictObject({
    expectedVersion: z.number().int().min(1),
    hypothesis: multiLineText(L.hypothesisMaxLength, false).optional(),
    change: multiLineText(L.changeMaxLength, false).optional(),
    conclusion: multiLineText(L.conclusionMaxLength, true).nullable().optional(),
    startDate: localDateSchema.optional(),
    durationDays: z.union(EXPERIMENT_DURATION_VALUES.map((d) => z.literal(d))).optional(),
    successRule: experimentSuccessRuleSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.successRule !== undefined && value.successRule.kind === 'improve_by') {
      if (value.successRule.value <= 0) {
        ctx.addIssue({ code: 'custom', path: ['successRule', 'value'], message: 'Must be > 0' });
      }
    }
  });
export type ExperimentUpdateInput = z.input<typeof experimentUpdateSchema>;
export type ExperimentUpdateRequest = z.output<typeof experimentUpdateSchema>;

/** `POST /experiments/{id}/cancel` and `…/evaluate`. */
export const experimentVersionSchema = z.strictObject({
  expectedVersion: z.number().int().min(1),
});
export type ExperimentVersionRequest = z.output<typeof experimentVersionSchema>;

/** `?status=a,b` — one or more stored states, comma-separated (default: every state). */
const statusList = z
  .string()
  .max(100)
  .optional()
  .transform((value, ctx) => {
    if (value === undefined || value.trim() === '') return [...EXPERIMENT_STATUS_VALUES];
    const parts = [...new Set(value.split(',').map((s) => s.trim()))];
    const parsed = z.array(z.enum(EXPERIMENT_STATUS_VALUES)).safeParse(parts);
    if (!parsed.success) {
      ctx.addIssue({ code: 'custom', message: 'Unknown status' });
      return z.NEVER;
    }
    return parsed.data;
  });

/** `GET /experiments?status&limit&cursor`: newest first. */
export const experimentListQuerySchema = z.strictObject({
  ...paginationQuerySchema.shape,
  limit: z.coerce.number().int().min(1).max(L.listMax).default(L.listDefault),
  status: statusList,
});
export type ExperimentListQuery = z.output<typeof experimentListQuerySchema>;

/**
 * Metric, subject and success rule together — the API re-checks a PATCHed rule against the
 * stored metric with it.
 */
export const experimentPlanSchema = z
  .strictObject({
    metricId: z.enum(EXPERIMENT_METRIC_ID_VALUES),
    subject: experimentSubjectSchema,
    successRule: experimentSuccessRuleSchema,
  })
  .superRefine(checkPlan);
