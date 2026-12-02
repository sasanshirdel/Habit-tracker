/**
 * Generated weekly and monthly reviews (backlog P6-06, ADR-0060): structured, rule-based reviews
 * of a closed period, built by the pure engine (`buildGeneratedReview`) from the metric registry
 * (ADR-0055) and the insight detectors (ADR-0057). No AI or language model: every line is a
 * template key filled with ids and numbers. The stored payload holds ids and numbers only; names
 * are resolved on read and a deleted habit, goal or task reads as `name: null`.
 */

export const GENERATED_REVIEW_KINDS = ['weekly', 'monthly'] as const;
export type GeneratedReviewKind = (typeof GENERATED_REVIEW_KINDS)[number];

/** `generated` — the period had data; `empty` — nothing to review (no judged habit, goal, task or focus). */
export const GENERATED_REVIEW_STATUSES = ['generated', 'empty'] as const;
export type GeneratedReviewStatus = (typeof GENERATED_REVIEW_STATUSES)[number];

export const GENERATED_REVIEW_ACTION_TYPES = [
  'review_habit',
  'plan_weekday',
  'review_habits',
  'review_tasks',
  'finish_overdue_tasks',
  'review_goal',
] as const;
export type GeneratedReviewActionType = (typeof GENERATED_REVIEW_ACTION_TYPES)[number];

export const GENERATED_REVIEW_GOAL_STATUSES = ['on_track', 'off_track', 'no_target'] as const;
export type GeneratedReviewGoalStatus = (typeof GENERATED_REVIEW_GOAL_STATUSES)[number];

export const GENERATED_REVIEW_LIMITS = {
  /** Generated reviews one list read answers by default, and at most. */
  listDefault: 12,
  listMax: 52,
  /** Rows kept per user and kind (older ones are pruned when a new one is stored). */
  keepWeekly: 104,
  keepMonthly: 36,
  /** Most items of one list inside a section. */
  itemsMax: 20,
  /** Most next actions. */
  nextActionsMax: 3,
} as const;

export interface GeneratedReviewRange {
  start: string;
  end: string;
}

export interface GeneratedReviewHabitLine {
  habitId: string;
  completed: number;
  missed: number;
  /** completed ÷ (completed + missed), 0..1. */
  rate: number;
}

export interface GeneratedReviewStreakLine {
  habitId: string;
  /** `day` — scheduled days; `period` — weeks or months (frequency habits). */
  unit: 'day' | 'period';
  length: number;
}

export interface GeneratedReviewWeekdayLine {
  /** ISO weekday, 1 = Monday … 7 = Sunday. */
  weekday: number;
  completed: number;
  missed: number;
  rate: number | null;
}

export interface GeneratedReviewGoalLine {
  goalId: string;
  /** Progress 0..1 at the period's end, or `null` when the goal has no measure. */
  progress: number | null;
  status: GeneratedReviewGoalStatus;
  targetDate: string | null;
}

export interface GeneratedReviewAction {
  type: GeneratedReviewActionType;
  /** `insight` — from an insight detector (ADR-0057); `rule` — a filler rule of ADR-0060. */
  source: 'insight' | 'rule';
  habitId: string | null;
  goalId: string | null;
  /** ISO weekday for `plan_weekday`. */
  weekday: number | null;
}

/** The engine's output — ids and numbers only. */
export interface GeneratedReviewPayload {
  rulesVersion: number;
  kind: GeneratedReviewKind;
  period: GeneratedReviewRange;
  previous: GeneratedReviewRange;
  /** The day after the period: the reference date of every "as of" value. */
  asOf: string;
  empty: boolean;
  achievements: {
    habits: GeneratedReviewHabitLine[];
    goalsCompleted: { goalId: string; completedOn: string }[];
    milestones: { goalId: string; count: number }[];
    tasksCompleted: number;
    taskIds: string[];
    focusSeconds: number;
    focusSessions: number;
    streaks: GeneratedReviewStreakLine[];
  };
  consistency: {
    completed: number;
    missed: number;
    skipped: number;
    completionRate: number | null;
    consistency: number | null;
    previousCompletionRate: number | null;
    previousConsistency: number | null;
    /** completionRate − previousCompletionRate, or `null` when either is missing. */
    change: number | null;
    weekdays: GeneratedReviewWeekdayLine[];
  };
  challenges: {
    habits: GeneratedReviewHabitLine[];
    overdueTasks: number;
    overdueTaskIds: string[];
    offTrackGoals: GeneratedReviewGoalLine[];
    weakWeekday: { weekday: number; rate: number; otherRate: number; gap: number } | null;
  };
  goals: GeneratedReviewGoalLine[];
  nextActions: GeneratedReviewAction[];
}

export interface GeneratedReviewSubjectName {
  id: string;
  /** Current name, or `null` when the item was deleted. */
  name: string | null;
}

/** `GET /reviews/generated/{id}` and each item of the list. */
export interface GeneratedReview {
  id: string;
  kind: GeneratedReviewKind;
  status: GeneratedReviewStatus;
  periodStart: string;
  periodEnd: string;
  timeZone: string;
  weekStart: 'saturday' | 'sunday' | 'monday';
  calendar: 'gregorian' | 'solar_hijri';
  rulesVersion: number;
  generatedAt: string;
  payload: GeneratedReviewPayload;
  /** Names of every habit, goal and task the payload refers to. */
  names: {
    habits: GeneratedReviewSubjectName[];
    goals: GeneratedReviewSubjectName[];
    tasks: GeneratedReviewSubjectName[];
  };
}

/** `GET /reviews/generated?kind&limit`: newest period first. */
export interface GeneratedReviewList {
  items: GeneratedReview[];
}
