/**
 * Reviews (backlog P4-09, ADR-0047): the contracts of the daily / weekly review API — a review of
 * one period (a local date, or the week containing it from the user's week start), its reflection
 * answers, and the planned-versus-actual metrics computed by the pure engine
 * (`reviewMetrics`, `@habit/habit-engine`). Completing a review freezes its metrics.
 */

import type { PlannerConflictType } from './planner.js';

export const REVIEW_KINDS = ['daily', 'weekly'] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

export const REVIEW_STATUSES = ['draft', 'completed'] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

/** The reflection questions, in the order the guided flow asks them. */
export const REVIEW_ANSWER_FIELDS = ['wentWell', 'wentBadly', 'lessons', 'nextFocus'] as const;
export type ReviewAnswerField = (typeof REVIEW_ANSWER_FIELDS)[number];

export const REVIEW_LIMITS = {
  answerMaxLength: 2000,
  ratingMin: 1,
  ratingMax: 5,
  listDefault: 20,
  listMax: 50,
} as const;

/** Version of the metrics shape stored in a completed review's snapshot. */
export const REVIEW_METRICS_VERSION = 1;

export interface ReviewMetrics {
  /** Shape version of this object (frozen snapshots keep the version they were saved with). */
  metricsVersion: number;
  period: { kind: ReviewKind; startDate: string; endDate: string };
  /** The date overdue tasks are judged against: the day after the period, or today if earlier. */
  referenceDate: string;
  planned: {
    totalMinutes: number;
    byKind: { task: number; focus: number; break: number; event: number };
    blockCount: number;
    availableMinutes: number;
  };
  plannedTasks: {
    planned: number;
    done: number;
    notDone: number;
    /** Whole percent rounded down; `null` when no task was planned. */
    completionRate: number | null;
    doneMinutes: number;
    notDoneMinutes: number;
  };
  completed: { total: number; planned: number; unplanned: number };
  estimates: {
    count: number;
    estimatedMinutes: number;
    actualMinutes: number;
    differenceMinutes: number;
  };
  overdueOpen: number;
  conflicts: { total: number; byKind: Record<PlannerConflictType, number> };
  days: { date: string; plannedMinutes: number; blockCount: number; completedTasks: number }[];
}

export interface ReviewAnswers {
  wentWell: string | null;
  wentBadly: string | null;
  lessons: string | null;
  nextFocus: string | null;
}

export interface Review {
  id: string;
  kind: ReviewKind;
  /** First local date of the period. */
  periodStart: string;
  /** Last local date of the period (equal to `periodStart` for a daily review). */
  periodEnd: string;
  status: ReviewStatus;
  completedAt: string | null;
  answers: ReviewAnswers;
  /** 1..5, or `null`. */
  rating: number | null;
  /**
   * Completed: the snapshot frozen at completion. Draft: computed live on read (`null` in lists).
   */
  metrics: ReviewMetrics | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** `GET /reviews/preview`: the period of a date, its live metrics and its review if there is one. */
export interface ReviewPreview {
  kind: ReviewKind;
  periodStart: string;
  periodEnd: string;
  today: string;
  timeZone: string;
  metrics: ReviewMetrics;
  review: Review | null;
}

export interface ReviewList {
  items: Review[];
  /** Pass as `before` for the next page; `null` = no more. */
  nextBefore: string | null;
}
