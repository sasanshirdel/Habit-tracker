/**
 * Improvement experiments (backlog P6-05, ADR-0059): "I will change X for N days and see whether
 * metric M moves". An experiment names a hypothesis, the change, one registry metric about one
 * subject, an experiment window (7, 14, 21 or 28 days) and a success rule; its baseline is the
 * same number of days immediately before the start. When the window has closed the engine's
 * `evaluateExperiment` measures both windows and decides the outcome — deterministically, from
 * the explicit minimum samples of `EXPERIMENT_RULES` (`@habit/habit-engine`).
 *
 * Results are descriptive: "completion was 80 % during vs 50 % before". A change during an
 * experiment does not prove what caused it, and no text says it does.
 */
import type { PageInfo } from './pagination.js';
import type { RecommendationOutcome } from './recommendations.js';

/** Stored states. `planned` → `running` → `completed`; `planned` / `running` → `cancelled`. */
export const EXPERIMENT_STATUSES = ['planned', 'running', 'completed', 'cancelled'] as const;
export type ExperimentStatus = (typeof EXPERIMENT_STATUSES)[number];

/**
 * What the user sees, computed on read from the stored state and the user's local today (a GET
 * never writes): a planned experiment whose start has come is `running`; a running one whose
 * window has closed is `awaiting_evaluation` until the nightly job (or `POST …/evaluate`)
 * completes it.
 */
export const EXPERIMENT_PHASES = [
  'planned',
  'running',
  'awaiting_evaluation',
  'completed',
  'cancelled',
] as const;
export type ExperimentPhase = (typeof EXPERIMENT_PHASES)[number];

/**
 * The registry metrics an experiment can follow (P6-01, ADR-0055), each about one subject kind:
 * - `habits.completion_rate` — one habit (`habit`) or all habits (`habits`), completed ÷ judged;
 * - `habits.weekday_completion` — one habit on one ISO weekday (`habit` + `weekday`);
 * - `tasks.on_time_rate` — tasks completed in the window with a due date, share on time (`tasks`);
 * - `focus.time` — completed focus seconds per day of the window (`focus`).
 */
export const EXPERIMENT_METRIC_IDS = [
  'habits.completion_rate',
  'habits.weekday_completion',
  'tasks.on_time_rate',
  'focus.time',
] as const;
export type ExperimentMetricId = (typeof EXPERIMENT_METRIC_IDS)[number];

export const EXPERIMENT_SUBJECT_KINDS = ['habit', 'habits', 'tasks', 'focus'] as const;
export type ExperimentSubjectKind = (typeof EXPERIMENT_SUBJECT_KINDS)[number];

export interface ExperimentSubject {
  kind: ExperimentSubjectKind;
  /** The habit's id for `habit` (it may since have been deleted), else `null`. */
  id: string | null;
  /** ISO weekday 1..7 (1 = Monday) for `habits.weekday_completion`, else `null`. */
  weekday: number | null;
  /** The habit's current name (answers only; never stored), `null` otherwise. */
  name: string | null;
}

/** Window lengths in days. */
export const EXPERIMENT_DURATIONS = [7, 14, 21, 28] as const;
export type ExperimentDuration = (typeof EXPERIMENT_DURATIONS)[number];

/**
 * When the experiment counts as a success, in the metric's own unit (a share 0..1 for the rates,
 * seconds per day for `focus.time`):
 * - `at_least` — the experiment value ≥ `value`;
 * - `improve_by` — the experiment value ≥ baseline value + `value` (a share is capped at 1).
 * Comparisons are inclusive, after rounding to 4 decimals (shares) or whole seconds.
 */
export const EXPERIMENT_RULE_KINDS = ['at_least', 'improve_by'] as const;
export type ExperimentRuleKind = (typeof EXPERIMENT_RULE_KINDS)[number];

export interface ExperimentSuccessRule {
  kind: ExperimentRuleKind;
  value: number;
}

/** An inclusive range of local dates. */
export interface ExperimentRange {
  from: string;
  to: string;
}

/** One measured window. */
export interface ExperimentSide {
  range: ExperimentRange;
  /** The metric over the window; `null` when nothing could be measured (no judged occurrence). */
  value: number | null;
  /**
   * What the value rests on: judged occurrences (habits), tasks completed with a due date
   * (tasks), days counted (focus).
   */
  sampleSize: number;
  /** The raw counts (e.g. `{ completed, missed }`, `{ onTime, due }`, `{ seconds, days }`). */
  counts: Record<string, number>;
}

/** The engine's evaluation of a closed window, stored when the experiment completes. */
export interface ExperimentEvaluation {
  baseline: ExperimentSide;
  result: ExperimentSide;
  /** The value the result had to reach, `null` when it could not be set (no baseline). */
  target: number | null;
  /** `result.value − baseline.value`, `null` when either is `null`. */
  delta: number | null;
  /** The smallest sample each window needs (`EXPERIMENT_RULES`). */
  minSamples: number;
  /**
   * `helped`: rule met with enough data; `no_change`: not met with enough data; `unclear`: too
   * little data to say.
   */
  outcome: RecommendationOutcome;
  /** Why `unclear`: which window had too little data. `null` otherwise. */
  unclearReason: 'baseline_insufficient' | 'result_insufficient' | null;
  /** Experiment rules version the evaluation used. */
  rulesVersion: number;
}

/** A running experiment's value so far (provisional: the window is still open). */
export interface ExperimentProgress {
  /** 1-based day of the window today. */
  day: number;
  of: number;
  /** The window so far (start … today). */
  soFar: ExperimentSide;
}

export interface Experiment {
  id: string;
  /** The recommendation it was started from (`null`: standalone, or the row is gone). */
  recommendationId: string | null;
  status: ExperimentStatus;
  phase: ExperimentPhase;
  hypothesis: string;
  change: string;
  metricId: ExperimentMetricId;
  subject: ExperimentSubject;
  successRule: ExperimentSuccessRule;
  /** The `durationDays` days before the start. */
  baseline: ExperimentRange;
  /** `start` … `start + durationDays − 1`. */
  window: ExperimentRange;
  durationDays: ExperimentDuration;
  /** Set while `running` (phase), else `null`. */
  progress: ExperimentProgress | null;
  /** Set once `completed`. */
  evaluation: ExperimentEvaluation | null;
  outcome: RecommendationOutcome | null;
  /** The user's conclusion (at most `EXPERIMENT_LIMITS.conclusionMaxLength`). */
  conclusion: string | null;
  startedAt: string | null;
  evaluatedAt: string | null;
  cancelledAt: string | null;
  /** Send as `expectedVersion` with a write. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

/** `GET /experiments`. */
export interface ExperimentList {
  data: Experiment[];
  page: PageInfo;
  counts: Record<ExperimentStatus, number>;
  /** The user's local today and calendar settings, for the dates. */
  today: string;
  calendar: 'gregorian' | 'solar_hijri';
}

export const EXPERIMENT_LIMITS = {
  hypothesisMaxLength: 500,
  changeMaxLength: 500,
  conclusionMaxLength: 1000,
  /** Most experiments one user keeps (every state). */
  maxRows: 200,
  /** Most `planned` + `running` experiments at once. */
  maxActive: 3,
  /** A start date may be this many days before today (a change already under way)… */
  startPastDays: 90,
  /** …or this many after it. */
  startFutureDays: 30,
  /** Largest `focus.time` rule value, seconds per day. */
  focusRuleMaxSeconds: 86_400,
  listDefault: 50,
  listMax: 100,
} as const;
