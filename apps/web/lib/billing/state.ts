import type {
  AccountPlan,
  BillingPaymentList,
  BillingPaymentView,
  CatalogPlan,
  CheckoutRefusalReason,
  PlanCurrency,
  PlanPriceInterval,
  PlanPriceView,
} from '@habit/shared-types';
import { CHECKOUT_REFUSAL_REASONS, DEFAULT_PLAN_KEY } from '@habit/shared-types';
import { isApiError } from '../api/errors';

/**
 * Pure rules of the customer billing page (backlog P9-08 part 2, ADR-0100). Everything here only
 * decides what the page **shows**; the API decides what is allowed (ADR-0082 `decideCheckout`,
 * the lifecycle table of ADR-0076) and refuses anything else with an error code the page
 * localises. Nothing here is trusted by the server.
 */

/** What the subscription card offers for the user's current assignment. */
export interface SubscriptionActions {
  /** Cancel at period end (trial or active with an end date). */
  cancel: boolean;
  /** Undo a cancel before the period ends (manual renewal; an auto-renewing one uses the portal). */
  resume: boolean;
  /** The provider-hosted portal (auto-renewing subscriptions only). */
  portal: boolean;
}

export function subscriptionActions(account: AccountPlan, now: Date): SubscriptionActions {
  const a = account.assignment;
  if (!a) return { cancel: false, resume: false, portal: false };
  const inForce = a.endsAt !== null && new Date(a.endsAt).getTime() > now.getTime();
  return {
    cancel: (a.status === 'active' || a.status === 'trial') && a.endsAt !== null,
    resume: a.status === 'canceled' && inForce && a.renewal === 'manual',
    portal: a.renewal === 'auto',
  };
}

/**
 * Why buying is not offered at all for the current assignment, as a hint before the user tries
 * (`null` = offer the plans). The same reasons the API answers with (409 `CHECKOUT_NOT_ALLOWED`).
 */
export function checkoutBlockedReason(account: AccountPlan): CheckoutRefusalReason | null {
  const a = account.assignment;
  if (!a) return null;
  if (a.renewal === 'auto' && a.status !== 'expired') return 'provider_subscription';
  if (a.status === 'canceled') return 'canceled';
  if (a.status === 'suspended') return 'suspended';
  if (a.status === 'active' && a.endsAt === null) return 'open_ended';
  return null;
}

/** One price that can be shown on the page, with the plan it belongs to. */
export interface OfferedPrice extends PlanPriceView {
  planKey: string;
}

/** Paid plans with at least one offered price (the free plan is never sold). */
export function paidPlans(plans: readonly CatalogPlan[]): CatalogPlan[] {
  return plans.filter((p) => p.key !== DEFAULT_PLAN_KEY && p.prices.length > 0);
}

/** The currencies any paid plan is offered in, in catalog order, without duplicates. */
export function offeredCurrencies(plans: readonly CatalogPlan[]): PlanCurrency[] {
  const seen: PlanCurrency[] = [];
  for (const plan of paidPlans(plans)) {
    for (const price of plan.prices) if (!seen.includes(price.currency)) seen.push(price.currency);
  }
  return seen;
}

const INTERVAL_ORDER: Readonly<Record<PlanPriceInterval, number>> = {
  month: 0,
  year: 1,
  lifetime: 2,
};

/** A plan's prices in one currency, month → year → lifetime. Never mixes currencies. */
export function pricesIn(plan: CatalogPlan, currency: PlanCurrency): OfferedPrice[] {
  return plan.prices
    .filter((p) => p.currency === currency)
    .sort((a, b) => INTERVAL_ORDER[a.interval] - INTERVAL_ORDER[b.interval])
    .map((p) => ({ ...p, planKey: plan.key }));
}

/**
 * The currency shown first (a reversible default, ROADMAP decision #70 (3) is open): the currency
 * of the last succeeded payment when it is offered (renewals must use it, ADR-0082 §4), else IRR
 * for Persian and USD for English when offered, else the first offered one.
 */
export function defaultCurrency(
  offered: readonly PlanCurrency[],
  locale: string,
  payments: BillingPaymentList | undefined,
): PlanCurrency | null {
  const last = payments?.payments.find((p) => p.status === 'succeeded')?.currency;
  if (last && offered.includes(last)) return last;
  const preferred: PlanCurrency = locale === 'fa' ? 'IRR' : 'USD';
  if (offered.includes(preferred)) return preferred;
  return offered[0] ?? null;
}

/** The refusal reason of a 409 `CHECKOUT_NOT_ALLOWED`, when the API sent a known one. */
export function refusalReason(error: unknown): CheckoutRefusalReason | null {
  if (!isApiError(error) || error.code !== 'CHECKOUT_NOT_ALLOWED') return null;
  const reason = (error.details as { reason?: unknown } | null | undefined)?.reason;
  return typeof reason === 'string' &&
    (CHECKOUT_REFUSAL_REASONS as readonly string[]).includes(reason)
    ? (reason as CheckoutRefusalReason)
    : null;
}

/**
 * After the provider returns the browser, the page asks the API for the payment until it is no
 * longer `pending` (the callback, the webhook or the hourly reconciliation settle it — ADR-0078).
 * The `?payment=` value in the address is **never** read for the outcome.
 */
export type ReturnOutcome = 'checking' | 'succeeded' | 'failed' | 'refunded' | 'still_pending';

/** How often and how many times the page re-reads a pending payment (≈ 1 minute in total). */
export const RETURN_POLL_MS = 3_000;
export const RETURN_POLL_MAX = 20;

export function returnOutcome(
  payment: Pick<BillingPaymentView, 'status'> | undefined,
  reads: number,
): ReturnOutcome {
  if (!payment) return reads >= RETURN_POLL_MAX ? 'still_pending' : 'checking';
  switch (payment.status) {
    case 'succeeded':
      return 'succeeded';
    case 'declined':
    case 'canceled':
      return 'failed';
    case 'refunded':
    case 'partially_refunded':
      return 'refunded';
    case 'pending':
      return reads >= RETURN_POLL_MAX ? 'still_pending' : 'checking';
  }
}

/** Only an `https:` provider page is followed (UX guard; the API chose the URL). */
export function safeProviderUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}
