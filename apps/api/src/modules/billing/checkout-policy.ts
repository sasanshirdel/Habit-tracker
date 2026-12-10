import type {
  BillingPaymentPurpose,
  CheckoutRefusalReason,
  PlanAssignmentStatus,
  PlanCurrency,
  PlanPriceInterval,
} from '@habit/shared-types';

/**
 * What a checkout may buy (backlog P9-08, ADR-0082 §2). Pure: no database, no clock of its own.
 * The checkout reads the user's current subscription and asks this module whether a payment is
 * allowed, what it is for (`initial` / `renewal` / `recovery`, which picks the lifecycle event
 * the settled payment applies: `activate` / `renew` / `recover`) and the paid-through date it
 * buys. Every refusal here is one the lifecycle would refuse later, after the money moved — so
 * it is refused **before** any provider call.
 */

/** The user's current subscription as the checkout sees it; `null` = none (free, or over). */
export interface CheckoutSubject {
  status: PlanAssignmentStatus;
  planKey: string | null;
  /** End of the current period; null = open-ended. */
  endsAt: Date | null;
}

export interface CheckoutTarget {
  planKey: string;
  interval: PlanPriceInterval;
  currency: PlanCurrency;
}

export interface CheckoutContext {
  current: CheckoutSubject | null;
  /** A provider subscription (Stripe) still renews or runs for this user. */
  providerSubscription: boolean;
  /** Currency of the user's latest successful payment, or null when they never paid. */
  lastPaidCurrency: PlanCurrency | null;
  target: CheckoutTarget;
  now: Date;
}

export type CheckoutDecision =
  | { ok: true; purpose: BillingPaymentPurpose; periodEnd: Date | null }
  | { ok: false; reason: CheckoutRefusalReason };

/**
 * `base` plus one billing interval, in UTC calendar terms: a month keeps the day of month,
 * clamped to the last day of a shorter month (Jan 31 → Feb 28/29); a year keeps the date
 * (Feb 29 → Feb 28). `lifetime` has no end (null).
 */
export function addInterval(base: Date, interval: PlanPriceInterval): Date | null {
  if (interval === 'lifetime') return null;
  const months = interval === 'month' ? 1 : 12;
  const y = base.getUTCFullYear();
  const m = base.getUTCMonth() + months;
  const targetYear = y + Math.floor(m / 12);
  const targetMonth = m % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const day = Math.min(base.getUTCDate(), lastDay);
  return new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      day,
      base.getUTCHours(),
      base.getUTCMinutes(),
      base.getUTCSeconds(),
      base.getUTCMilliseconds(),
    ),
  );
}

const refuse = (reason: CheckoutRefusalReason): CheckoutDecision => ({ ok: false, reason });

export function decideCheckout(ctx: CheckoutContext): CheckoutDecision {
  const { current, target, now } = ctx;
  if (ctx.providerSubscription) return refuse('provider_subscription');

  // No subscription, or a trial: the first paid period starts now (`activate`).
  if (current === null || current.status === 'trial') {
    return { ok: true, purpose: 'initial', periodEnd: addInterval(now, target.interval) };
  }

  switch (current.status) {
    case 'canceled':
      return refuse('canceled');
    case 'suspended':
      return refuse('suspended');
    case 'active':
    case 'grace':
    case 'past_due': {
      if (current.planKey !== null && current.planKey !== target.planKey) {
        return refuse('plan_change');
      }
      // A lifetime price is a one-off first purchase, not another period.
      if (target.interval === 'lifetime') return refuse('plan_change');
      if (current.status === 'active' && current.endsAt === null) return refuse('open_ended');
      if (ctx.lastPaidCurrency !== null && ctx.lastPaidCurrency !== target.currency) {
        return refuse('currency_mismatch');
      }
      if (current.status === 'past_due') {
        return { ok: true, purpose: 'recovery', periodEnd: addInterval(now, target.interval) };
      }
      // Early renewal extends the current period; after the end (grace) it starts now.
      const base =
        current.status === 'active' && current.endsAt !== null && current.endsAt > now
          ? current.endsAt
          : now;
      return { ok: true, purpose: 'renewal', periodEnd: addInterval(base, target.interval) };
    }
    default:
      // `expired` / `refunded` never reach here (the reader returns null for them).
      return { ok: true, purpose: 'initial', periodEnd: addInterval(now, target.interval) };
  }
}
