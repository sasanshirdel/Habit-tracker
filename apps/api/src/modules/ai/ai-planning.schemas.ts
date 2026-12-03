import { z } from 'zod';
import {
  AI_PLAN_DRAFT_KINDS,
  AI_PLAN_DRAFT_STATUSES,
  AI_PLAN_FALLBACK_REASONS,
  AI_PLANNING_LIMITS,
  PLANNER_SUGGESTION_REASONS,
} from '@habit/shared-types';
import {
  aiGoalBreakdownRequestSchema,
  aiPlanApplyRequestSchema,
  aiWeekPlanRequestSchema,
} from '@habit/shared-validation';
import { component, errorEnvelopeWith } from '../../openapi/index.js';

/**
 * Schemas of the AI planning routes (backlog P7-06, ADR-0066). Request rules come from
 * `@habit/shared-validation`; response schemas mirror `@habit/shared-types` (asserted in
 * `ai-planning.test.ts`).
 */

const L = AI_PLANNING_LIMITS;
const instant = (description: string) => z.iso.datetime().meta({ description });
const localDate = (description: string) => z.iso.date().meta({ description });
const minute = z.int().min(0).max(1440);

export const aiGoalIdParamSchema = z.uuid().meta({ description: 'Id of one of your goals.' });
export const aiPlanDraftIdParamSchema = z
  .uuid()
  .meta({ description: 'Id of one of your planning drafts.' });

export const aiGoalBreakdownBodySchema = aiGoalBreakdownRequestSchema.meta({
  description:
    'Language of the proposal (`en` default) and an optional idempotency `requestId` (UUID).',
});
export const aiWeekPlanBodySchema = aiWeekPlanRequestSchema.meta({
  description:
    'Any date of the week to plan (default today; the week follows your week-start setting), the language (`en` default) and an optional idempotency `requestId` (UUID).',
});
export const aiPlanApplyBodySchema = aiPlanApplyRequestSchema.meta({
  description: `The items you keep, by key (at most ${L.applyItemsMax}), with optional edits: \`title\` and \`date\` (a milestone's target date or a task's due date; \`null\` clears it; clamped into the goal's range). Weekly-plan blocks take no edits. Items you leave out are not created.`,
});

const breakdownTaskSchema = component(
  z.strictObject({
    key: z.string(),
    title: z.string().min(1).max(L.titleMaxLength),
    estimatedMinutes: z.int().min(1).max(L.estimateMinutesMax).nullable(),
    dueDate: localDate('Due date inside the goal’s range.').nullable(),
    urgent: z.boolean().nullable(),
    important: z.boolean().nullable(),
  }),
  { id: 'AiBreakdownTask', description: 'A proposed task (linked to the goal when applied).' },
);

const breakdownMilestoneSchema = component(
  z.strictObject({
    key: z.string(),
    title: z.string().min(1).max(L.titleMaxLength),
    targetDate: localDate('Target date inside the goal’s range.').nullable(),
    tasks: z.array(breakdownTaskSchema).max(L.tasksPerMilestoneMax),
  }),
  { id: 'AiBreakdownMilestone', description: 'A proposed milestone and its tasks.' },
);

const goalBreakdownSchema = component(
  z.strictObject({
    goalId: z.uuid(),
    range: z.strictObject({
      start: localDate('First allowed date.'),
      end: localDate('Last allowed date.').nullable(),
    }),
    milestones: z.array(breakdownMilestoneSchema).min(L.milestonesMin).max(L.milestonesMax),
  }),
  { id: 'AiGoalBreakdown', description: 'A proposed breakdown of one goal.' },
);

const weekPlanBlockSchema = component(
  z.strictObject({
    key: z.string(),
    taskId: z.uuid(),
    title: z.string(),
    date: localDate('Local date of the block.'),
    startMinute: minute,
    endMinute: minute,
    bufferBeforeMinutes: z.int().min(0),
    bufferAfterMinutes: z.int().min(0),
    reasons: z.array(z.enum(PLANNER_SUGGESTION_REASONS)),
    rationale: z.string().max(L.rationaleMaxLength).nullable(),
  }),
  { id: 'AiWeekPlanBlock', description: 'A proposed planner block (passed the conflict check).' },
);

const weekPlanSchema = component(
  z.strictObject({
    weekStart: localDate('First day of the week.'),
    weekEnd: localDate('Last day of the week.'),
    source: z.enum(['ai', 'deterministic']),
    fallbackReason: z.enum(AI_PLAN_FALLBACK_REASONS).nullable(),
    blocks: z.array(weekPlanBlockSchema).max(L.weekBlocksMax),
    dropped: z.int().min(0),
    unplannedTasks: z.int().min(0),
  }),
  { id: 'AiWeekPlan', description: 'A proposed plan of your week.' },
);

const applyResultSchema = component(
  z.strictObject({
    milestones: z.int().min(0),
    tasks: z.int().min(0),
    blocks: z.int().min(0),
    skipped: z.int().min(0),
    taskIds: z.array(z.uuid()),
    blockIds: z.array(z.uuid()),
  }),
  { id: 'AiPlanApplyResult', description: 'What an apply created.' },
);

export const aiPlanDraftSchema = component(
  z.strictObject({
    id: z.uuid(),
    kind: z.enum(AI_PLAN_DRAFT_KINDS),
    status: z.enum(AI_PLAN_DRAFT_STATUSES),
    goalId: z.uuid().nullable(),
    breakdown: goalBreakdownSchema.nullable(),
    weekPlan: weekPlanSchema.nullable(),
    result: applyResultSchema.nullable(),
    errorCode: z.string().nullable(),
    expiresAt: instant(`When an unapplied draft expires (${L.expiryMinutes} minutes).`),
    decidedAt: instant('When it was applied or discarded.').nullable(),
    createdAt: instant('Proposed (UTC).'),
  }),
  {
    id: 'AiPlanDraft',
    description:
      'An AI goal breakdown or weekly plan to review. Nothing is created until you apply it.',
  },
);

export const aiPlanNotFoundErrorSchema = component(
  errorEnvelopeWith(z.literal('NOT_FOUND'), z.unknown().optional()),
  {
    id: 'AiPlanNotFoundError',
    description:
      '404 `NOT_FOUND`: not one of your goals or drafts — missing and someone else’s look the same.',
  },
);

export const aiPlanConflictErrorSchema = component(
  errorEnvelopeWith(z.enum(['CONFLICT', 'IDEMPOTENCY_KEY_REUSED']), z.unknown().optional()),
  {
    id: 'AiPlanConflictError',
    description:
      '409 `CONFLICT` (`details.reason` `expired`, `discarded` or `already_applied`), or `IDEMPOTENCY_KEY_REUSED`.',
  },
);

export const aiInvalidOutputErrorSchema = component(
  errorEnvelopeWith(z.literal('AI_INVALID_OUTPUT'), z.unknown().optional()),
  {
    id: 'AiInvalidOutputError',
    description: '502 `AI_INVALID_OUTPUT`: the AI answered, but not in a usable shape. Try again.',
  },
);
