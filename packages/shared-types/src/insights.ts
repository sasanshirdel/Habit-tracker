/**
 * Insights (backlog P6-03, ADR-0057, `docs/metrics.md` §9): the contract of `GET /insights` —
 * evidence-backed, rule-based observations about the user's own habits and tasks, computed on
 * read by the pure detectors in `@habit/habit-engine` from P6-01 registry metrics.
 *
 * Every insight is described by message keys with numeric parameters only (`insights.types.*`
 * in the web catalogues), never by free text built from user content. Wording is neutral and
 * descriptive: no praise or blame, no causal claims (checked by a test over every template).
 */
import type { AnalyticsMetricId } from './analytics.js';

/**
 * Detector types, in the order insights of the same confidence are listed:
 * - `high_completion` — a habit completed on a large share of its judged occurrences (the PRD's
 *   "strong habit");
 * - `low_completion` — a habit completed on a small share (the PRD's "weak or inconsistent
 *   habit");
 * - `completion_trend_up` / `completion_trend_down` — overall habit completion of the recent
 *   weeks compared with the weeks before;
 * - `missed_weekday` — one weekday of a habit clearly below its other scheduled days;
 * - `task_overload` — more open tasks overdue or due soon than are usually completed.
 */
export const INSIGHT_TYPES = [
  'high_completion',
  'low_completion',
  'completion_trend_up',
  'completion_trend_down',
  'missed_weekday',
  'task_overload',
] as const;
export type InsightType = (typeof INSIGHT_TYPES)[number];

/** Confidence from explicit minimum-data thresholds (ADR-0057); never `high` below them. */
export const INSIGHT_CONFIDENCES = ['low', 'medium', 'high'] as const;
export type InsightConfidence = (typeof INSIGHT_CONFIDENCES)[number];

/** What an insight is about: one habit, all habits together, or the user's tasks. */
export const INSIGHT_SUBJECT_KINDS = ['habit', 'habits', 'tasks'] as const;
export type InsightSubjectKind = (typeof INSIGHT_SUBJECT_KINDS)[number];

/** Where the suggested action leads (the web builds the link; no URL comes from the server). */
export const INSIGHT_ACTION_TARGETS = ['habit', 'habits', 'overview', 'tasks', 'planner'] as const;
export type InsightActionTarget = (typeof INSIGHT_ACTION_TARGETS)[number];

/** Message parameters: numbers only (counts, ratios 0..1, an ISO weekday 1..7, days, weeks). */
export type InsightParams = Readonly<Record<string, number>>;

/** Inclusive local dates (the profile time zone). */
export interface InsightRange {
  from: string;
  to: string;
}

export interface InsightSubject {
  kind: InsightSubjectKind;
  /** The habit's id for `habit`; `null` for `habits` and `tasks`. */
  id: string | null;
  /** The habit's current name for `habit` (shown as the card title, never inside a message). */
  name: string | null;
}

/** The numbers behind one range of an insight. */
export interface InsightEvidenceSide {
  range: InsightRange;
  /** Judged occurrences, scheduled weekday dates or tasks counted — the data the rule saw. */
  sampleSize: number;
  /** Weeks of the range with at least one sample. */
  periodsWithData: number;
  /** Named numbers (counts, ratios 0..1). */
  values: Readonly<Record<string, number>>;
}

export interface InsightEvidence extends InsightEvidenceSide {
  /** The range compared with (trends: the earlier weeks; weekday: the other weekdays). */
  comparison: InsightEvidenceSide | null;
}

export interface InsightMessage {
  /** next-intl key under `insights.types.<type>`. */
  key: string;
  params: InsightParams;
}

export interface Insight {
  /**
   * Stable fingerprint `v1:<type>:<subject kind>:<subject id or ->:<from>..<to>` — the same data
   * and range give the same id on every read. P6-04 (recommendations) refers to insights by it.
   */
  id: string;
  /** `<type>:<subject kind>:<subject id or ->` — the same observation across ranges. */
  key: string;
  type: InsightType;
  subject: InsightSubject;
  /** The registry metric the statement is about (ADR-0055). */
  metricId: AnalyticsMetricId;
  confidence: InsightConfidence;
  /** The range the statement covers (the evidence's range). */
  range: InsightRange;
  evidence: InsightEvidence;
  description: InsightMessage;
  action: InsightMessage & { target: InsightActionTarget };
  /** How to tell whether the action helped: a measurable result over a stated number of weeks. */
  successMeasure: InsightMessage;
}

/** `GET /insights`. */
export interface InsightsResponse {
  /** Today in the profile time zone; ranges are whole weeks that ended before it. */
  today: string;
  timeZone: string;
  weekStart: 'saturday' | 'sunday' | 'monday';
  calendar: 'gregorian' | 'solar_hijri';
  /** Detector rules version (bumped when a threshold or rule changes). */
  rulesVersion: number;
  /** Highest confidence first; at most `INSIGHT_LIMITS.maxInsights`. */
  insights: Insight[];
}

export const INSIGHT_LIMITS = {
  /** Most insights one read answers. */
  maxInsights: 20,
  /** Most habits the per-habit detectors look at (the most recently created are skipped). */
  maxHabits: 100,
} as const;
