/**
 * Recommendations (backlog P6-04, ADR-0058): the lifecycle of an insight (P6-03, ADR-0057) once it
 * is shown to the user — detected → presented → accepted / rejected → experimenting → evaluated →
 * archived — with the user's feedback. The transition table lives in `@habit/habit-engine`
 * (`RECOMMENDATION_TRANSITIONS`); rows live in the `recommendations` table.
 *
 * A recommendation keeps a snapshot of the insight it was presented with (evidence, params, range,
 * rules version), so its text stays the same after the detector rules or the data change. The
 * experiment details (duration, baseline vs result, evaluation) are P6-05 (#61): here the
 * `experimenting` and `evaluated` states only carry their time stamps and an outcome.
 */
import type { Insight, InsightSubjectKind, InsightType } from './insights.js';
import type { PageInfo } from './pagination.js';

/** Lifecycle states, in lifecycle order. */
export const RECOMMENDATION_STATUSES = [
  'detected',
  'presented',
  'accepted',
  'rejected',
  'experimenting',
  'evaluated',
  'archived',
] as const;
export type RecommendationStatus = (typeof RECOMMENDATION_STATUSES)[number];

/** Who moves a recommendation: the user (the API) or the sync (detection, cooldown, queue). */
export const RECOMMENDATION_ACTORS = ['user', 'system'] as const;
export type RecommendationActor = (typeof RECOMMENDATION_ACTORS)[number];

/** Why the user said "not for me" (required with `rejected`, optional with `archived`). */
export const RECOMMENDATION_FEEDBACK_REASONS = [
  'not_relevant',
  'already_doing',
  'too_hard',
  'wrong_data',
  'other',
] as const;
export type RecommendationFeedbackReason = (typeof RECOMMENDATION_FEEDBACK_REASONS)[number];

/** How an experiment ended (required with `evaluated`; the evaluation itself is P6-05). */
export const RECOMMENDATION_OUTCOMES = ['helped', 'no_change', 'unclear'] as const;
export type RecommendationOutcome = (typeof RECOMMENDATION_OUTCOMES)[number];

export interface RecommendationFeedback {
  reason: RecommendationFeedbackReason;
  /** Optional free text, at most `RECOMMENDATION_LIMITS.noteMaxLength` characters. */
  note: string | null;
}

/** When each state was entered (UTC, ISO 8601); `null` until it was. */
export interface RecommendationTimestamps {
  detectedAt: string;
  presentedAt: string | null;
  acceptedAt: string | null;
  rejectedAt: string | null;
  experimentStartedAt: string | null;
  evaluatedAt: string | null;
  archivedAt: string | null;
}

export interface Recommendation {
  id: string;
  /** The insight's fingerprint when it was (last) detected (`v<rules>:<type>:…:<from>..<to>`). */
  insightId: string;
  /** `<type>:<subject kind>:<subject id or ->` — one open recommendation per key. */
  insightKey: string;
  type: InsightType;
  subjectKind: InsightSubjectKind;
  /** The habit's id for `habit` (it may since have been deleted), else `null`. */
  subjectId: string | null;
  status: RecommendationStatus;
  /** Detector rules version of the snapshot. */
  rulesVersion: number;
  /**
   * The insight as it was presented (as detected while still `detected`). `subject.name` is the
   * habit's current name, `null` when the habit was deleted.
   */
  insight: Insight;
  feedback: RecommendationFeedback | null;
  outcome: RecommendationOutcome | null;
  timestamps: RecommendationTimestamps;
  /** Send as `expectedVersion` with a transition. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** `GET /recommendations`. */
export interface RecommendationList {
  data: Recommendation[];
  page: PageInfo;
  /** How many of the user's recommendations are in each state. */
  counts: Record<RecommendationStatus, number>;
  /** The profile's calendar, for the dates of the evidence. */
  calendar: 'gregorian' | 'solar_hijri';
}

/** `POST /recommendations/sync`: what one sync changed. */
export interface RecommendationSyncResult {
  rulesVersion: number;
  /** New rows (each `detected`, then `presented` when a slot was free). */
  created: number;
  /** Rows moved `detected` → `presented`, new ones included. */
  presented: number;
  /** Rows the sync archived (queued insights no longer detected; rejections past cooldown). */
  archived: number;
  /** Insights skipped because their key is open or in its cooldown. */
  suppressed: number;
  /** True when the per-user row cap stopped new rows. */
  capped: boolean;
}

export const RECOMMENDATION_LIMITS = {
  /** Feedback note. */
  noteMaxLength: 500,
  /** Most recommendations `presented` at once; newer insights wait as `detected`. */
  maxPresented: 6,
  /** Most rows one user keeps (every state); the sync creates no more beyond it. */
  maxRows: 500,
  /** Days a rejected or archived key stays suppressed before it may be detected again. */
  cooldownDays: 28,
  listDefault: 50,
  listMax: 100,
} as const;
