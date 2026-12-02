/**
 * Recommendation lifecycle (backlog P6-04, ADR-0058): the state machine of a recommendation built
 * on an insight (P6-03, ADR-0057) and the plan of one sync of detected insights against the
 * user's stored recommendations. Pure — no I/O, no clock: `now` is an argument.
 *
 * ```
 * detected → presented → accepted → experimenting → evaluated
 *                      ↘ rejected
 * every state but archived → archived (terminal)
 * ```
 *
 * Every allowed move is a row of {@link RECOMMENDATION_TRANSITIONS} with the actors that may make
 * it; anything else — a move back, a skip, a same-state move, anything out of `archived` — is
 * refused with a typed error. `archived` is terminal: an insight seen again after its cooldown
 * becomes a new recommendation, never a revived one.
 */
import type {
  Insight,
  RecommendationActor,
  RecommendationFeedback,
  RecommendationOutcome,
  RecommendationStatus,
  RecommendationTimestamps,
} from '@habit/shared-types';
import { RECOMMENDATION_LIMITS, RECOMMENDATION_STATUSES } from '@habit/shared-types';

type Edge = Readonly<{ to: RecommendationStatus; actors: readonly RecommendationActor[] }>;

const USER = ['user'] as const;
const SYSTEM = ['system'] as const;
const BOTH = ['user', 'system'] as const;

/**
 * The allowed transitions, from → to, and who may make each:
 * - `detected → presented` only by the sync (a slot among the shown ones became free);
 * - `presented → accepted | rejected` only by the user; `→ archived` by the user ("dismiss");
 * - `accepted → experimenting` by the user (starting an experiment, P6-05 / ADR-0059, or the
 *   plain state change); `experimenting → evaluated` by the user (with an outcome) or by the
 *   system when the experiment's evaluation completes (its computed outcome); `experimenting →
 *   accepted` only by the system, when the user cancels the experiment (so it can start again);
 * - `→ archived` from every other state by the user; the sync archives a queued (`detected`)
 *   insight that is no longer detected and a rejection whose cooldown is over.
 */
export const RECOMMENDATION_TRANSITIONS: Readonly<Record<RecommendationStatus, readonly Edge[]>> =
  Object.freeze({
    detected: [
      { to: 'presented', actors: SYSTEM },
      { to: 'archived', actors: BOTH },
    ],
    presented: [
      { to: 'accepted', actors: USER },
      { to: 'rejected', actors: USER },
      { to: 'archived', actors: USER },
    ],
    accepted: [
      { to: 'experimenting', actors: USER },
      { to: 'archived', actors: USER },
    ],
    rejected: [{ to: 'archived', actors: BOTH }],
    experimenting: [
      { to: 'evaluated', actors: BOTH },
      { to: 'accepted', actors: SYSTEM },
      { to: 'archived', actors: USER },
    ],
    evaluated: [{ to: 'archived', actors: USER }],
    archived: [],
  });

/** States that still hold their insight key (at most one per user and key). */
export const OPEN_RECOMMENDATION_STATUSES: readonly RecommendationStatus[] = Object.freeze(
  RECOMMENDATION_STATUSES.filter((s) => s !== 'archived'),
);

/** The time stamp each state sets when it is entered. */
export const RECOMMENDATION_STAMPS: Readonly<
  Record<RecommendationStatus, keyof RecommendationTimestamps>
> = Object.freeze({
  detected: 'detectedAt',
  presented: 'presentedAt',
  accepted: 'acceptedAt',
  rejected: 'rejectedAt',
  experimenting: 'experimentStartedAt',
  evaluated: 'evaluatedAt',
  archived: 'archivedAt',
});

/** The states `from` may move to, for `actor` (or for anyone when omitted). */
export function allowedTransitions(
  from: RecommendationStatus,
  actor?: RecommendationActor,
): RecommendationStatus[] {
  return RECOMMENDATION_TRANSITIONS[from]
    .filter((e) => actor === undefined || e.actors.includes(actor))
    .map((e) => e.to);
}

export type RecommendationTransitionErrorCode =
  /** No such edge in the table. */
  | 'invalid_transition'
  /** The edge exists, but not for this actor (e.g. the user cannot "present"). */
  | 'actor_not_allowed'
  | 'feedback_required'
  | 'feedback_not_allowed'
  | 'outcome_required'
  | 'outcome_not_allowed';

export interface RecommendationTransitionRequest {
  to: RecommendationStatus;
  actor: RecommendationActor;
  /** Required with `rejected`; optional with `archived` (user only); refused otherwise. */
  feedback?: RecommendationFeedback | null;
  /** Required with `evaluated`; refused otherwise. */
  outcome?: RecommendationOutcome | null;
}

export type RecommendationTransitionResult =
  | {
      ok: true;
      from: RecommendationStatus;
      to: RecommendationStatus;
      /** The time stamp to set to the transition's instant. */
      stamp: keyof RecommendationTimestamps;
      /** New feedback to store (`undefined`: keep what is stored). */
      feedback: RecommendationFeedback | undefined;
      /** New outcome to store (`undefined`: keep what is stored). */
      outcome: RecommendationOutcome | undefined;
    }
  | {
      ok: false;
      error: {
        code: RecommendationTransitionErrorCode;
        from: RecommendationStatus;
        to: RecommendationStatus;
        /** What `from` may move to for this actor. */
        allowed: RecommendationStatus[];
      };
    };

/** Checks one move against the table and the feedback / outcome rules; never throws. */
export function transitionRecommendation(
  from: RecommendationStatus,
  request: RecommendationTransitionRequest,
): RecommendationTransitionResult {
  const { to, actor } = request;
  const fail = (code: RecommendationTransitionErrorCode): RecommendationTransitionResult => ({
    ok: false,
    error: { code, from, to, allowed: allowedTransitions(from, actor) },
  });
  const edge = RECOMMENDATION_TRANSITIONS[from].find((e) => e.to === to);
  if (!edge) return fail('invalid_transition');
  if (!edge.actors.includes(actor)) return fail('actor_not_allowed');
  const feedback = request.feedback ?? null;
  const outcome = request.outcome ?? null;
  if (to === 'rejected' && feedback === null) return fail('feedback_required');
  if (feedback !== null && !(to === 'rejected' || (to === 'archived' && actor === 'user'))) {
    return fail('feedback_not_allowed');
  }
  if (to === 'evaluated' && outcome === null) return fail('outcome_required');
  if (outcome !== null && to !== 'evaluated') return fail('outcome_not_allowed');
  return {
    ok: true,
    from,
    to,
    stamp: RECOMMENDATION_STAMPS[to],
    feedback: feedback ?? undefined,
    outcome: outcome ?? undefined,
  };
}

/** The parts of a stored recommendation the sync looks at. */
export interface RecommendationSyncRow {
  id: string;
  insightKey: string;
  status: RecommendationStatus;
  rejectedAt: Date | null;
  archivedAt: Date | null;
}

export interface RecommendationSyncLimits {
  maxPresented: number;
  maxRows: number;
  cooldownDays: number;
}

export interface RecommendationSyncPlan {
  /** New rows, in insight order; `present` = shown at once (else they wait as `detected`). */
  create: { insight: Insight; present: boolean }[];
  /** Queued rows to move `detected → presented`, with the insight as detected now. */
  present: { id: string; insight: Insight }[];
  /** Rows the sync archives (queued insights no longer detected; rejections past cooldown). */
  archive: { id: string; from: RecommendationStatus }[];
  /** Insights skipped: their key is open, or closed within the cooldown. */
  suppressed: number;
  /** True when `maxRows` stopped new rows. */
  capped: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * When a closed key's cooldown starts: the user's rejection when there was one (the sync archives
 * a rejection later, which must not restart it), else the archive instant.
 */
const closedAt = (row: RecommendationSyncRow): Date | null =>
  row.status === 'archived' || row.status === 'rejected'
    ? (row.rejectedAt ?? row.archivedAt)
    : null;

/**
 * Plans one sync of the insights detected now (highest confidence first, as `detectInsights`
 * answers them) against the user's rows:
 * 1. a queued (`detected`) row whose key is no longer detected is archived;
 * 2. an insight whose key has an open row is skipped (`suppressed`), except a queued row, which
 *    is kept with the insight as detected now, and a rejection older than the cooldown, which is
 *    archived so the insight can return as a new row;
 * 3. an insight whose key was rejected or archived within `cooldownDays` is skipped;
 * 4. the rest become new rows while the user has fewer than `maxRows` (else `capped`);
 * 5. free slots (`maxPresented` minus the rows `presented` now) go to queued and new rows in
 *    insight order; the others stay `detected`.
 * Deterministic for the same input.
 */
export function planRecommendationSync(input: {
  insights: readonly Insight[];
  rows: readonly RecommendationSyncRow[];
  now: Date;
  limits?: Partial<RecommendationSyncLimits>;
}): RecommendationSyncPlan {
  const limits: RecommendationSyncLimits = {
    maxPresented: input.limits?.maxPresented ?? RECOMMENDATION_LIMITS.maxPresented,
    maxRows: input.limits?.maxRows ?? RECOMMENDATION_LIMITS.maxRows,
    cooldownDays: input.limits?.cooldownDays ?? RECOMMENDATION_LIMITS.cooldownDays,
  };
  const cooldownStart = input.now.getTime() - limits.cooldownDays * DAY_MS;
  const open = new Map<string, RecommendationSyncRow>();
  const lastClosed = new Map<string, number>();
  for (const row of input.rows) {
    if (row.status !== 'archived') open.set(row.insightKey, row);
    const at = closedAt(row);
    if (at !== null) {
      lastClosed.set(row.insightKey, Math.max(lastClosed.get(row.insightKey) ?? 0, at.getTime()));
    }
  }
  const detected = new Map<string, Insight>();
  for (const insight of input.insights) {
    if (!detected.has(insight.key)) detected.set(insight.key, insight);
  }

  const plan: RecommendationSyncPlan = {
    create: [],
    present: [],
    archive: [],
    suppressed: 0,
    capped: false,
  };
  for (const row of open.values()) {
    if (row.status === 'detected' && !detected.has(row.insightKey)) {
      plan.archive.push({ id: row.id, from: 'detected' });
    }
  }

  // Candidates for a slot, in insight order: queued rows (kind `queued`) and new ones.
  const candidates: ({ kind: 'queued'; id: string } | { kind: 'new' })[] = [];
  const insightsOf: Insight[] = [];
  let rowCount = input.rows.length;
  for (const insight of detected.values()) {
    const row = open.get(insight.key);
    if (row?.status === 'detected') {
      candidates.push({ kind: 'queued', id: row.id });
      insightsOf.push(insight);
      continue;
    }
    if (row?.status === 'rejected' && row.rejectedAt && row.rejectedAt.getTime() <= cooldownStart) {
      plan.archive.push({ id: row.id, from: 'rejected' });
    } else if (row) {
      plan.suppressed += 1;
      continue;
    }
    if ((lastClosed.get(insight.key) ?? 0) > cooldownStart) {
      plan.suppressed += 1;
      continue;
    }
    if (rowCount >= limits.maxRows) {
      plan.capped = true;
      continue;
    }
    rowCount += 1;
    candidates.push({ kind: 'new' });
    insightsOf.push(insight);
  }

  let slots = limits.maxPresented - input.rows.filter((r) => r.status === 'presented').length;
  candidates.forEach((candidate, i) => {
    const insight = insightsOf[i]!;
    const present = slots > 0;
    if (present) slots -= 1;
    if (candidate.kind === 'new') plan.create.push({ insight, present });
    else if (present) plan.present.push({ id: candidate.id, insight });
  });
  return plan;
}
