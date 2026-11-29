import { z } from 'zod';
import {
  HABIT_DATE_MAX,
  HABIT_DATE_MIN,
  habitDateSchema,
  multiLineText,
  singleLineText,
} from './habits.js';

/**
 * Input rules of goals (backlog P4-01, ADR-0039), shared by the API and the web forms. The value
 * lists repeat `@habit/shared-types` (this package does not depend on it; a test in the API keeps
 * them equal).
 */
export const GOAL_TYPE_VALUES = [
  'personal',
  'professional',
  'financial',
  'health',
  'learning',
  'outcome',
  'process',
  'numeric',
  'custom',
] as const;
export const GOAL_PRIORITY_VALUES = ['low', 'medium', 'high', 'critical'] as const;
export const GOAL_STATUS_VALUES = [
  'not_started',
  'in_progress',
  'on_hold',
  'completed',
  'abandoned',
] as const;
export const GOAL_LIST_STATE_VALUES = ['active', 'archived', 'deleted'] as const;
export const GOAL_SORT_VALUES = ['priority', 'target_date', 'created'] as const;

export const GOAL_LIMITS = {
  titleMaxLength: 200,
  descriptionMaxLength: 2000,
  successCriteriaMaxLength: 1000,
  customTypeMaxLength: 40,
  unitMaxLength: 24,
  /** Largest target amount (`numeric(15,3)`). */
  targetValueMax: 999_999_999_999,
  targetValueDecimals: 3,
  dateMin: HABIT_DATE_MIN,
  dateMax: HABIT_DATE_MAX,
} as const;

export const goalTypeSchema = z.enum(GOAL_TYPE_VALUES);
export const goalPrioritySchema = z.enum(GOAL_PRIORITY_VALUES);
export const goalStatusSchema = z.enum(GOAL_STATUS_VALUES);

/** Goal title, 1..200 characters after normalisation. */
export const goalTitleSchema = singleLineText(GOAL_LIMITS.titleMaxLength);
/** Description, up to 2000 characters; blank → `null`. */
export const goalDescriptionSchema = multiLineText(GOAL_LIMITS.descriptionMaxLength, true)
  .nullable()
  .transform((v) => v ?? null);
/** Measurable success criteria, up to 1000 characters; blank → `null`. */
export const goalSuccessCriteriaSchema = multiLineText(GOAL_LIMITS.successCriteriaMaxLength, true)
  .nullable()
  .transform((v) => v ?? null);
/** The user's label for a custom goal type, 1..40 characters. */
export const goalCustomTypeSchema = singleLineText(GOAL_LIMITS.customTypeMaxLength);
/** Unit of the target amount, 1..24 characters. */
export const goalUnitSchema = singleLineText(GOAL_LIMITS.unitMaxLength);
/** A target amount: 0..999,999,999,999 with at most three decimals. */
export const goalTargetValueSchema = z
  .number()
  .min(0)
  .max(GOAL_LIMITS.targetValueMax)
  .refine((v) => Math.abs(Math.round(v * 1000) - v * 1000) < 1e-6, {
    message: 'Must have at most 3 decimal places',
  });
/** A goal date: a local `YYYY-MM-DD` between 2000-01-01 and 2099-12-31. */
export const goalDateSchema = habitDateSchema;

const expectedVersionSchema = z.number().int().min(1);

interface GoalShapeForRules {
  type?: string | undefined;
  customType?: string | null | undefined;
  targetValue?: number | null | undefined;
  targetUnit?: string | null | undefined;
  startDate?: string | undefined;
  targetDate?: string | null | undefined;
}

/** A field-level problem of a goal as a whole (also applied by the API to merged edits). */
export interface GoalRuleIssue {
  path: [string];
  message: string;
}

/**
 * Rules that span fields: a custom type needs its label (and only a custom type has one), a
 * numeric goal needs a target amount, a unit needs an amount, and the target date is not before
 * the start date. Fields that are `undefined` are not checked.
 */
export function goalRuleIssues(goal: GoalShapeForRules): GoalRuleIssue[] {
  const issues: GoalRuleIssue[] = [];
  if (goal.type !== undefined && goal.customType !== undefined) {
    if (goal.type === 'custom' && goal.customType === null) {
      issues.push({ path: ['customType'], message: 'Custom goals need a type name' });
    }
    if (goal.type !== 'custom' && goal.customType !== null) {
      issues.push({ path: ['customType'], message: 'Only custom goals have a type name' });
    }
  }
  if (goal.type === 'numeric' && goal.targetValue === null) {
    issues.push({ path: ['targetValue'], message: 'Numeric goals need a target amount' });
  }
  if (
    goal.targetUnit !== undefined &&
    goal.targetUnit !== null &&
    goal.targetValue !== undefined &&
    goal.targetValue === null
  ) {
    issues.push({ path: ['targetUnit'], message: 'A unit needs a target amount' });
  }
  if (
    goal.startDate !== undefined &&
    goal.targetDate !== undefined &&
    goal.targetDate !== null &&
    goal.targetDate < goal.startDate
  ) {
    issues.push({ path: ['targetDate'], message: 'Must not be before the start date' });
  }
  return issues;
}

/**
 * A new goal. `startDate` defaults to the user's today (profile time zone, applied by the API);
 * `priority` to `medium`, `status` to `not_started`. New goals are always private.
 */
export const goalCreateSchema = z
  .strictObject({
    title: goalTitleSchema,
    description: goalDescriptionSchema.default(null),
    type: goalTypeSchema,
    customType: goalCustomTypeSchema.nullable().default(null),
    successCriteria: goalSuccessCriteriaSchema.default(null),
    targetValue: goalTargetValueSchema.nullable().default(null),
    targetUnit: goalUnitSchema.nullable().default(null),
    categoryId: z.uuid().nullable().default(null),
    startDate: goalDateSchema.optional(),
    targetDate: goalDateSchema.nullable().default(null),
    priority: goalPrioritySchema.default('medium'),
    status: goalStatusSchema.default('not_started'),
  })
  .superRefine((value, ctx) => {
    for (const issue of goalRuleIssues(value)) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
  });
export type GoalCreateInput = z.input<typeof goalCreateSchema>;
export type GoalCreateRequest = z.output<typeof goalCreateSchema>;

/**
 * An edit of a goal: any non-empty subset of the fields (status included); `null` clears an
 * optional one. The API re-checks {@link goalRuleIssues} on the merged goal. `expectedVersion`
 * (optional) refuses the edit with `VERSION_CONFLICT` if the goal changed meanwhile — unless the
 * edit changes nothing.
 */
export const goalUpdateSchema = z
  .strictObject({
    title: goalTitleSchema.optional(),
    description: goalDescriptionSchema.optional(),
    type: goalTypeSchema.optional(),
    customType: goalCustomTypeSchema.nullable().optional(),
    successCriteria: goalSuccessCriteriaSchema.optional(),
    targetValue: goalTargetValueSchema.nullable().optional(),
    targetUnit: goalUnitSchema.nullable().optional(),
    categoryId: z.uuid().nullable().optional(),
    startDate: goalDateSchema.optional(),
    targetDate: goalDateSchema.nullable().optional(),
    priority: goalPrioritySchema.optional(),
    status: goalStatusSchema.optional(),
    expectedVersion: expectedVersionSchema.optional(),
  })
  .refine(
    (value) =>
      Object.entries(value).some(([key, v]) => v !== undefined && key !== 'expectedVersion'),
    { message: 'Change at least one field' },
  )
  .refine(
    (value) =>
      value.startDate === undefined ||
      value.targetDate === undefined ||
      value.targetDate === null ||
      value.targetDate >= value.startDate,
    { message: 'Must not be before the start date', path: ['targetDate'] },
  );
export type GoalUpdateInput = z.input<typeof goalUpdateSchema>;
export type GoalUpdateRequest = z.output<typeof goalUpdateSchema>;

/**
 * Query of the goal list: `state` (default `active`), optional `status`, `type` and `categoryId`
 * (an id, or `none`) filters, and `sort` (default `priority`).
 */
export const goalListQuerySchema = z.strictObject({
  state: z.enum(GOAL_LIST_STATE_VALUES).default('active'),
  status: goalStatusSchema.optional(),
  type: goalTypeSchema.optional(),
  categoryId: z.union([z.uuid(), z.literal('none')]).optional(),
  sort: z.enum(GOAL_SORT_VALUES).default('priority'),
});
export type GoalListQuery = z.output<typeof goalListQuerySchema>;

/** `?expectedVersion=` of archive / restore / delete / undelete. */
export const goalExpectedVersionQuerySchema = z.strictObject({
  expectedVersion: z.coerce.number().int().min(1).optional(),
});
export type GoalExpectedVersionQuery = z.output<typeof goalExpectedVersionQuerySchema>;

// ── Milestones and progress (backlog P4-02, ADR-0041) ───────────────────────────────────────────

export const GOAL_PROGRESS_ENTRY_KIND_VALUES = ['record', 'correction', 'void'] as const;

export const GOAL_PROGRESS_LIMITS = {
  milestoneMax: 50,
  progressEntryMax: 1000,
  milestoneTitleMaxLength: 200,
  milestoneDescriptionMaxLength: 1000,
  noteMaxLength: 500,
  /** Largest progress amount either way (`numeric(15,3)`). */
  amountMax: GOAL_LIMITS.targetValueMax,
} as const;

/** Milestone title, 1..200 characters after normalisation. */
export const goalMilestoneTitleSchema = singleLineText(
  GOAL_PROGRESS_LIMITS.milestoneTitleMaxLength,
);
/** Milestone description, up to 1000 characters; blank → `null`. */
export const goalMilestoneDescriptionSchema = multiLineText(
  GOAL_PROGRESS_LIMITS.milestoneDescriptionMaxLength,
  true,
)
  .nullable()
  .transform((v) => v ?? null);
/** Note of a progress entry, up to 500 characters; blank → `null`. */
export const goalProgressNoteSchema = multiLineText(GOAL_PROGRESS_LIMITS.noteMaxLength, true)
  .nullable()
  .transform((v) => v ?? null);
/**
 * A progress amount: non-zero, at most 999,999,999,999 either way, at most three decimals.
 * Negative amounts record a setback.
 */
export const goalProgressAmountSchema = z
  .number()
  .min(-GOAL_PROGRESS_LIMITS.amountMax)
  .max(GOAL_PROGRESS_LIMITS.amountMax)
  .refine((v) => v !== 0, { message: 'Must not be zero' })
  .refine((v) => Math.abs(Math.round(v * 1000) - v * 1000) < 1e-6, {
    message: 'Must have at most 3 decimal places',
  });

/** A new milestone, appended at the end of the goal's order. */
export const goalMilestoneCreateSchema = z.strictObject({
  title: goalMilestoneTitleSchema,
  description: goalMilestoneDescriptionSchema.default(null),
  targetDate: goalDateSchema.nullable().default(null),
  targetAmount: goalTargetValueSchema.nullable().default(null),
  expectedVersion: expectedVersionSchema.optional(),
});
export type GoalMilestoneCreateInput = z.input<typeof goalMilestoneCreateSchema>;
export type GoalMilestoneCreateRequest = z.output<typeof goalMilestoneCreateSchema>;

/** An edit of a milestone (non-empty subset; `null` clears an optional field), ticking included. */
export const goalMilestoneUpdateSchema = z
  .strictObject({
    title: goalMilestoneTitleSchema.optional(),
    description: goalMilestoneDescriptionSchema.optional(),
    targetDate: goalDateSchema.nullable().optional(),
    targetAmount: goalTargetValueSchema.nullable().optional(),
    done: z.boolean().optional(),
    expectedVersion: expectedVersionSchema.optional(),
  })
  .refine(
    (value) =>
      Object.entries(value).some(([key, v]) => v !== undefined && key !== 'expectedVersion'),
    { message: 'Change at least one field' },
  );
export type GoalMilestoneUpdateInput = z.input<typeof goalMilestoneUpdateSchema>;
export type GoalMilestoneUpdateRequest = z.output<typeof goalMilestoneUpdateSchema>;

/** The goal's milestones in their new order: every current milestone exactly once. */
export const goalMilestoneOrderSchema = z.strictObject({
  milestoneIds: z
    .array(z.uuid())
    .max(GOAL_PROGRESS_LIMITS.milestoneMax)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      message: 'Each milestone exactly once',
    }),
  expectedVersion: expectedVersionSchema.optional(),
});
export type GoalMilestoneOrderRequest = z.output<typeof goalMilestoneOrderSchema>;

/**
 * A new progress entry (append-only history):
 * - `record`: `amount` on `date` (default: the user's today; never after it);
 * - `correction`: replaces the entry `replacesId` with a new `amount` (and `date`, default the
 *   replaced entry's date);
 * - `void`: cancels the entry `replacesId` (no amount, keeps its date).
 * Only an entry that still stands can be replaced.
 */
export const goalProgressEntryCreateSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('record'),
    amount: goalProgressAmountSchema,
    date: goalDateSchema.optional(),
    note: goalProgressNoteSchema.default(null),
    expectedVersion: expectedVersionSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('correction'),
    replacesId: z.uuid(),
    amount: goalProgressAmountSchema,
    date: goalDateSchema.optional(),
    note: goalProgressNoteSchema.default(null),
    expectedVersion: expectedVersionSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('void'),
    replacesId: z.uuid(),
    note: goalProgressNoteSchema.default(null),
    expectedVersion: expectedVersionSchema.optional(),
  }),
]);
export type GoalProgressEntryCreateInput = z.input<typeof goalProgressEntryCreateSchema>;
export type GoalProgressEntryCreateRequest = z.output<typeof goalProgressEntryCreateSchema>;
