import {
  PLAN_ASSIGNMENT_STATUSES,
  SUBSCRIPTION_EVENTS,
  SUBSCRIPTION_GRACE_DAYS,
  type PlanAssignmentStatus,
  type SubscriptionEvent,
} from '@habit/shared-types';
import { describe, expect, it } from 'vitest';
import { pickCurrentAssignment, type AssignmentLike } from './entitlements.js';
import {
  CREATING_EVENTS,
  SUBSCRIPTION_TRANSITIONS,
  SubscriptionTransitionError,
  TERMINAL_STATES,
  canTransition,
  graceCutoff,
  nextStatus,
  type LifecycleState,
  type TransitionContext,
} from './subscription-lifecycle.js';

const NOW = new Date(Date.UTC(2026, 11, 26, 12, 0, 0));
const DAY = 86_400_000;
const LATER = new Date(NOW.getTime() + 10 * DAY);
const EARLIER = new Date(NOW.getTime() - DAY);
const STATES: LifecycleState[] = [null, ...PLAN_ASSIGNMENT_STATUSES];

/** The expected table, written out by hand (from → event → to); anything else is refused. */
const EXPECTED: Record<string, Partial<Record<SubscriptionEvent, PlanAssignmentStatus>>> = {
  none: { start_trial: 'trial', activate: 'active', admin_grant: 'active' },
  trial: { activate: 'active', cancel: 'canceled', suspend: 'suspended', expire: 'expired' },
  active: {
    renew: 'active',
    payment_failed: 'past_due',
    period_ended: 'grace', // manual renewal (the default)
    cancel: 'canceled',
    suspend: 'suspended',
    expire: 'expired',
    refund: 'refunded',
  },
  past_due: { recover: 'active', suspend: 'suspended', expire: 'expired', refund: 'refunded' },
  grace: { renew: 'active', suspend: 'suspended', expire: 'expired', refund: 'refunded' },
  canceled: { resume: 'active', suspend: 'suspended', expire: 'expired', refund: 'refunded' },
  suspended: { reinstate: 'active', expire: 'expired', refund: 'refunded' },
  expired: { refund: 'refunded' },
  refunded: {},
};

/** A context in which every guard passes (period in the future, previous = active). */
const OPEN: TransitionContext = { renewal: 'manual', previous: 'active', endsAt: LATER, now: NOW };

describe('subscription lifecycle state machine (P9-03, ADR-0076)', () => {
  it('the transition table is exactly the documented one', () => {
    for (const from of STATES) {
      for (const event of SUBSCRIPTION_EVENTS) {
        const expected = EXPECTED[from ?? 'none']![event];
        expect(canTransition(from, event), `${from ?? 'none'} --${event}-->`).toBe(
          expected !== undefined,
        );
        if (expected !== undefined) expect(nextStatus(from, event, OPEN)).toBe(expected);
      }
    }
  });

  it('every (state, event) pair has defined behaviour: a valid state or a typed refusal', () => {
    // Property-style: every state × event × a spread of contexts.
    const contexts: TransitionContext[] = [
      OPEN,
      {},
      { renewal: 'auto', endsAt: EARLIER, now: NOW, previous: null },
      { renewal: 'manual', endsAt: null, now: NOW, previous: 'trial' },
      { renewal: 'auto', endsAt: LATER, now: NOW, previous: 'expired' },
      { endsAt: LATER, now: NOW, previous: 'canceled' },
    ];
    let outcomes = 0;
    for (const from of STATES) {
      for (const event of SUBSCRIPTION_EVENTS) {
        for (const ctx of contexts) {
          try {
            const to = nextStatus(from, event, ctx);
            expect(PLAN_ASSIGNMENT_STATUSES).toContain(to);
            expect(canTransition(from, event)).toBe(true);
          } catch (error) {
            expect(error).toBeInstanceOf(SubscriptionTransitionError);
            expect((error as SubscriptionTransitionError).code).toBe(
              'INVALID_SUBSCRIPTION_TRANSITION',
            );
          }
          outcomes += 1;
        }
      }
    }
    expect(outcomes).toBe(STATES.length * SUBSCRIPTION_EVENTS.length * contexts.length);
  });

  it('every state is reachable from "none" and every non-terminal state can end', () => {
    const reached = new Set<string>(['none']);
    let frontier: LifecycleState[] = [null];
    while (frontier.length > 0) {
      const next: LifecycleState[] = [];
      for (const from of frontier) {
        for (const event of SUBSCRIPTION_EVENTS) {
          const target = SUBSCRIPTION_TRANSITIONS[event][from ?? 'none'];
          if (target === undefined) continue;
          const tos: PlanAssignmentStatus[] =
            target === 'by_renewal'
              ? ['grace', 'past_due']
              : target === 'previous'
                ? ['trial', 'active', 'past_due', 'grace', 'canceled']
                : [target];
          for (const to of tos) {
            if (!reached.has(to)) {
              reached.add(to);
              next.push(to);
            }
          }
        }
      }
      frontier = next;
    }
    expect([...reached].sort()).toEqual(['none', ...PLAN_ASSIGNMENT_STATUSES].sort());
    expect([...TERMINAL_STATES].sort()).toEqual(['expired', 'refunded']);
    for (const s of PLAN_ASSIGNMENT_STATUSES) {
      if (s === 'expired' || s === 'refunded') continue;
      expect(canTransition(s, 'expire') || canTransition(s, 'refund'), s).toBe(true);
    }
    expect([...CREATING_EVENTS].sort()).toEqual(['activate', 'admin_grant', 'start_trial']);
  });

  it('refusals carry a reason', () => {
    const reason = (from: LifecycleState, event: SubscriptionEvent, ctx = OPEN) => {
      try {
        nextStatus(from, event, ctx);
        return 'ok';
      } catch (error) {
        return (error as SubscriptionTransitionError).reason;
      }
    };
    expect(reason(null, 'renew')).toBe('no_subscription');
    expect(reason('active', 'start_trial')).toBe('already_subscribed');
    expect(reason('active', 'activate')).toBe('already_subscribed');
    expect(reason('expired', 'renew')).toBe('invalid_transition');
    expect(reason('refunded', 'expire')).toBe('invalid_transition');
    expect(reason('trial', 'refund')).toBe('invalid_transition');
    // Resume only before the period ends.
    expect(reason('canceled', 'resume', { ...OPEN, endsAt: EARLIER })).toBe('period_over');
    expect(reason('canceled', 'resume', { ...OPEN, endsAt: NOW })).toBe('period_over');
    // A period is needed to fall past due or into grace.
    expect(reason('active', 'period_ended', { ...OPEN, endsAt: null })).toBe('no_period');
    expect(reason('active', 'payment_failed', { ...OPEN, endsAt: null })).toBe('no_period');
    // Resume / reinstate return only to a state they may return to.
    expect(reason('canceled', 'resume', { ...OPEN, previous: null })).toBe('unknown_previous');
    expect(reason('canceled', 'resume', { ...OPEN, previous: 'past_due' })).toBe(
      'unknown_previous',
    );
    expect(reason('suspended', 'reinstate', { ...OPEN, previous: 'expired' })).toBe(
      'unknown_previous',
    );
  });

  it('context-dependent targets', () => {
    expect(nextStatus('active', 'period_ended', { ...OPEN, renewal: 'manual' })).toBe('grace');
    expect(nextStatus('active', 'period_ended', { ...OPEN, renewal: 'auto' })).toBe('past_due');
    expect(nextStatus('active', 'period_ended', { endsAt: EARLIER })).toBe('grace');
    expect(nextStatus('canceled', 'resume', { ...OPEN, previous: 'trial' })).toBe('trial');
    expect(nextStatus('suspended', 'reinstate', { ...OPEN, previous: 'grace' })).toBe('grace');
    expect(nextStatus('suspended', 'reinstate', { ...OPEN, previous: 'canceled' })).toBe(
      'canceled',
    );
  });

  it('the grace cutoff is a fixed number of days after the period end (UTC)', () => {
    const end = new Date(Date.UTC(2027, 2, 20, 20, 30)); // around the Iranian new year
    expect(graceCutoff(end, SUBSCRIPTION_GRACE_DAYS).getTime() - end.getTime()).toBe(
      SUBSCRIPTION_GRACE_DAYS * DAY,
    );
  });

  describe('entitlements follow the state', () => {
    let seq = 0;
    const row = (over: Partial<AssignmentLike>): AssignmentLike => ({
      id: `s${++seq}`,
      planVersionId: 'v-pro',
      status: 'active',
      source: 'default',
      startsAt: new Date(NOW.getTime() - 40 * DAY),
      endsAt: LATER,
      createdAt: new Date(NOW.getTime() - 40 * DAY),
      ...over,
    });

    it('trial, active and canceled grant until the period end', () => {
      for (const status of ['trial', 'active', 'canceled'] as const) {
        expect(pickCurrentAssignment([row({ status })], NOW)).not.toBeNull();
        expect(pickCurrentAssignment([row({ status, endsAt: EARLIER })], NOW)).toBeNull();
      }
    });

    it('past_due and grace keep the plan until the grace cutoff, then fall back', () => {
      for (const status of ['past_due', 'grace'] as const) {
        const before = row({ status, endsAt: EARLIER, graceEndsAt: LATER });
        expect(pickCurrentAssignment([before], NOW)).toBe(before);
        expect(
          pickCurrentAssignment([row({ status, endsAt: EARLIER, graceEndsAt: NOW })], NOW),
        ).toBeNull();
        expect(pickCurrentAssignment([row({ status, endsAt: EARLIER })], NOW)).toBeNull();
      }
    });

    it('suspended, expired and refunded never grant (free fallback)', () => {
      for (const status of ['suspended', 'expired', 'refunded'] as const) {
        expect(pickCurrentAssignment([row({ status, endsAt: null })], NOW)).toBeNull();
        expect(pickCurrentAssignment([row({ status })], NOW)).toBeNull();
      }
    });
  });
});
