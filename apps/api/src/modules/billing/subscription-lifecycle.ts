import {
  PLAN_ASSIGNMENT_STATUSES,
  SUBSCRIPTION_EVENTS,
  type PlanAssignmentStatus,
  type PlanRenewalMode,
  type SubscriptionEvent,
} from '@habit/shared-types';

/**
 * The subscription lifecycle state machine (backlog P9-03, ADR-0076). Pure: no database, no clock
 * of its own. A subscription is a `user_plan_assignments` row; `null` stands for "no subscription
 * yet" (the free default), from which only the creating events start one.
 *
 * Every (state, event) pair is either a row of `SUBSCRIPTION_TRANSITIONS` or refused with a
 * `SubscriptionTransitionError` — there is no third outcome (unit-tested exhaustively).
 */

/** A state, or `null` before the subscription exists. */
export type LifecycleState = PlanAssignmentStatus | null;
/** Key of the "no subscription yet" pseudo-state in the transition table. */
export const NONE = 'none' as const;
type FromKey = PlanAssignmentStatus | typeof NONE;

/**
 * A target that depends on context: `renewal` (period end with manual renewal → grace, auto →
 * past_due) or `previous` (resume / reinstate return to the state before cancel / suspend).
 */
export type TransitionTarget = PlanAssignmentStatus | 'by_renewal' | 'previous';

/**
 * The transition table: event → from-state → target. Anything not listed is invalid.
 *
 * - `start_trial`, `admin_grant`: create a subscription (`trial` / `active`).
 * - `activate`: create an active one, or convert a trial.
 * - `renew`: a new period for `active` (early renewal) or `grace` (manual renewal after the end).
 * - `payment_failed`: a provider-reported failed renewal (reserved) → `past_due`.
 * - `period_ended` (lifecycle scan): an `active` period ended unrenewed → `grace` (manual renewal)
 *   or `past_due` (auto renewal that did not arrive).
 * - `recover`: a `past_due` subscription paid after all → `active`.
 * - `cancel`: cancel at period end; the plan is kept until `ends_at`.
 * - `resume`: undo a cancel before the period ends → the state before the cancel.
 * - `suspend` / `reinstate`: an operator hold (no plan while suspended) and its end.
 * - `expire`: the plan is over (end of trial, of a canceled period, of grace, or immediately).
 * - `refund` (P9-10 will drive it): the plan is withdrawn; terminal.
 */
export const SUBSCRIPTION_TRANSITIONS: Readonly<
  Record<SubscriptionEvent, Readonly<Partial<Record<FromKey, TransitionTarget>>>>
> = {
  start_trial: { none: 'trial' },
  activate: { none: 'active', trial: 'active' },
  admin_grant: { none: 'active' },
  renew: { active: 'active', grace: 'active' },
  payment_failed: { active: 'past_due' },
  period_ended: { active: 'by_renewal' },
  recover: { past_due: 'active' },
  cancel: { trial: 'canceled', active: 'canceled' },
  resume: { canceled: 'previous' },
  suspend: {
    trial: 'suspended',
    active: 'suspended',
    past_due: 'suspended',
    grace: 'suspended',
    canceled: 'suspended',
  },
  reinstate: { suspended: 'previous' },
  expire: {
    trial: 'expired',
    active: 'expired',
    past_due: 'expired',
    grace: 'expired',
    canceled: 'expired',
    suspended: 'expired',
  },
  refund: {
    active: 'refunded',
    past_due: 'refunded',
    grace: 'refunded',
    canceled: 'refunded',
    suspended: 'refunded',
    expired: 'refunded',
  },
};

/** Events that create a subscription (valid only from "none"). */
export const CREATING_EVENTS: readonly SubscriptionEvent[] = SUBSCRIPTION_EVENTS.filter(
  (e) => SUBSCRIPTION_TRANSITIONS[e].none !== undefined,
);

/** States a resume / reinstate may return to. */
const RESUMABLE: Readonly<Record<'resume' | 'reinstate', readonly PlanAssignmentStatus[]>> = {
  resume: ['trial', 'active'],
  reinstate: ['trial', 'active', 'past_due', 'grace', 'canceled'],
};

export type SubscriptionTransitionErrorReason =
  | 'invalid_transition'
  | 'already_subscribed'
  | 'no_subscription'
  | 'period_over'
  | 'no_period'
  | 'unknown_previous'
  | 'event_key_reused';

/** A refused lifecycle transition (typed; the service never applies a partial change). */
export class SubscriptionTransitionError extends Error {
  readonly code = 'INVALID_SUBSCRIPTION_TRANSITION';

  constructor(
    readonly reason: SubscriptionTransitionErrorReason,
    readonly from: LifecycleState,
    readonly event: SubscriptionEvent,
  ) {
    super(`Subscription transition refused (${reason}): ${from ?? NONE} --${event}-->`);
    this.name = 'SubscriptionTransitionError';
  }
}

export interface TransitionContext {
  /** Renewal mode of the subscription (for `period_ended`). */
  renewal?: PlanRenewalMode;
  /** The state before the last cancel / suspend (for `resume` / `reinstate`). */
  previous?: PlanAssignmentStatus | null;
  /** Current period end (null = open-ended). */
  endsAt?: Date | null;
  now?: Date;
}

/**
 * The state after `event` from `from`, or a `SubscriptionTransitionError`. Guards beyond the
 * table: `resume` only before the period ends; `payment_failed` / `period_ended` need a period;
 * `resume` / `reinstate` need a known previous state they may return to.
 */
export function nextStatus(
  from: LifecycleState,
  event: SubscriptionEvent,
  ctx: TransitionContext = {},
): PlanAssignmentStatus {
  const target = SUBSCRIPTION_TRANSITIONS[event][from ?? NONE];
  if (target === undefined) {
    let reason: SubscriptionTransitionErrorReason = 'invalid_transition';
    if (from === null) reason = 'no_subscription';
    else if (SUBSCRIPTION_TRANSITIONS[event].none !== undefined) reason = 'already_subscribed';
    throw new SubscriptionTransitionError(reason, from, event);
  }
  if ((event === 'payment_failed' || event === 'period_ended') && !ctx.endsAt) {
    throw new SubscriptionTransitionError('no_period', from, event);
  }
  if (event === 'resume') {
    const now = ctx.now ?? new Date();
    if (!ctx.endsAt || ctx.endsAt.getTime() <= now.getTime()) {
      throw new SubscriptionTransitionError('period_over', from, event);
    }
  }
  if (target === 'by_renewal') return ctx.renewal === 'auto' ? 'past_due' : 'grace';
  if (target === 'previous') {
    const allowed = RESUMABLE[event as 'resume' | 'reinstate'];
    if (!ctx.previous || !allowed.includes(ctx.previous)) {
      throw new SubscriptionTransitionError('unknown_previous', from, event);
    }
    return ctx.previous;
  }
  return target;
}

/** Whether `event` is defined from `from` in the table (guards aside). */
export function canTransition(from: LifecycleState, event: SubscriptionEvent): boolean {
  return SUBSCRIPTION_TRANSITIONS[event][from ?? NONE] !== undefined;
}

/** Terminal states: nothing leaves them except `refund` from `expired`. */
export const TERMINAL_STATES: readonly PlanAssignmentStatus[] = PLAN_ASSIGNMENT_STATUSES.filter(
  (s) =>
    SUBSCRIPTION_EVENTS.every(
      (e) => e === 'refund' || SUBSCRIPTION_TRANSITIONS[e][s] === undefined,
    ),
);

/**
 * Grace cutoff for a period that ends at `endsAt`: a fixed number of days after the period end
 * (UTC instants; independent of when the scan ran or the user's time zone).
 */
export function graceCutoff(endsAt: Date, graceDays: number): Date {
  return new Date(endsAt.getTime() + graceDays * 86_400_000);
}
