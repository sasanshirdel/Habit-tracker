import type { PlannerSuggestionReason } from './planner.js';

/**
 * AI goal breakdown and weekly planning assistance (backlog P7-06, ADR-0066). Both features answer
 * a **draft** (`ai_plan_drafts`): a proposal that changes nothing until the user reviews it —
 * unticks items, edits titles and dates — and applies it once. Drafts expire after
 * {@link AI_PLANNING_LIMITS.expiryMinutes} minutes, like the coach's tool proposals (ADR-0064).
 */
export const AI_PLANNING_LIMITS = {
  milestonesMin: 3,
  milestonesMax: 7,
  tasksPerMilestoneMax: 5,
  /** Longest title the AI may propose (milestones and tasks; longer ones are cut). */
  titleMaxLength: 120,
  /** Longest per-block rationale (longer ones are cut). */
  rationaleMaxLength: 200,
  estimateMinutesMax: 480,
  /** Proposed blocks per day in a weekly plan, and in the whole week. */
  weekBlocksPerDayMax: 4,
  weekBlocksMax: 28,
  /** Items in one apply request. */
  applyItemsMax: 50,
  expiryMinutes: 15,
} as const;

export const AI_PLAN_DRAFT_KINDS = ['goal_breakdown', 'weekly_plan'] as const;
export type AiPlanDraftKind = (typeof AI_PLAN_DRAFT_KINDS)[number];

/** `applying` is the short claim while an apply runs; `applied` / `failed` are final. */
export const AI_PLAN_DRAFT_STATUSES = [
  'proposed',
  'applying',
  'applied',
  'failed',
  'discarded',
  'expired',
] as const;
export type AiPlanDraftStatus = (typeof AI_PLAN_DRAFT_STATUSES)[number];

/** Why a weekly plan is the deterministic one only (no AI ranking or rationale). */
export const AI_PLAN_FALLBACK_REASONS = [
  'ai_unavailable',
  'quota',
  'rate',
  'budget',
  'invalid_output',
] as const;
export type AiPlanFallbackReason = (typeof AI_PLAN_FALLBACK_REASONS)[number];

/** A proposed task of a breakdown (`key` like `m1.t2`). */
export interface AiBreakdownTask {
  key: string;
  title: string;
  estimatedMinutes: number | null;
  /** Local date inside the goal's range, or `null`. */
  dueDate: string | null;
  /** Eisenhower hint (P4-08); `null` = not classified. */
  urgent: boolean | null;
  important: boolean | null;
}

/** A proposed milestone of a breakdown (`key` like `m1`). */
export interface AiBreakdownMilestone {
  key: string;
  title: string;
  /** Local date inside the goal's range, or `null`. */
  targetDate: string | null;
  tasks: AiBreakdownTask[];
}

export interface AiGoalBreakdown {
  goalId: string;
  /** The dates every proposed date was clamped to (`end` = the goal's target date, or `null`). */
  range: { start: string; end: string | null };
  milestones: AiBreakdownMilestone[];
}

/** One proposed planner block of a weekly plan; always feasible when proposed. */
export interface AiWeekPlanBlock {
  key: string;
  taskId: string;
  title: string;
  date: string;
  startMinute: number;
  endMinute: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  /** The deterministic engine's reasons (P4-10). */
  reasons: PlannerSuggestionReason[];
  /** The AI's short explanation; `null` in a fallback plan or when it gave none. */
  rationale: string | null;
}

export interface AiWeekPlan {
  /** The week (the user's week start), inclusive local dates. */
  weekStart: string;
  weekEnd: string;
  /** `ai` = ranked and explained by AI; `deterministic` = the engine's plan only. */
  source: 'ai' | 'deterministic';
  fallbackReason: AiPlanFallbackReason | null;
  /** In the AI's order (most important first); each passed the conflict check. */
  blocks: AiWeekPlanBlock[];
  /** Candidates dropped by the feasibility check. */
  dropped: number;
  /** Open tasks that found no room this week. */
  unplannedTasks: number;
}

/** What an apply created (counts and ids). */
export interface AiPlanApplyResult {
  milestones: number;
  tasks: number;
  blocks: number;
  /** Selected items that could not be created (e.g. a block that no longer fits). */
  skipped: number;
  taskIds: string[];
  blockIds: string[];
}

export interface AiPlanDraft {
  id: string;
  kind: AiPlanDraftKind;
  status: AiPlanDraftStatus;
  goalId: string | null;
  breakdown: AiGoalBreakdown | null;
  weekPlan: AiWeekPlan | null;
  result: AiPlanApplyResult | null;
  /** Machine-readable cause of `failed`. */
  errorCode: string | null;
  expiresAt: string;
  decidedAt: string | null;
  createdAt: string;
}
