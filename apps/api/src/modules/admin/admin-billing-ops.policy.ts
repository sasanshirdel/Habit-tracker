import {
  COUPON_ROUNDING_UNIT,
  DEFAULT_PLAN_KEY,
  ENTITLEMENT_DEFINITIONS,
  PROVIDER_MINIMUM_MINOR,
  type EntitlementKey,
  type PlanCurrency,
  type PlanPriceInterval,
} from '@habit/shared-types';
import type { AdminPlanDraftInput } from './admin-billing-ops.schemas.js';

/**
 * Pure rules of billing administration part 2 (backlog P10-08, ADR-0095), unit-tested.
 */

/** Why a plan draft cannot be created as asked (409 `ADMIN_PLAN_EDIT_REFUSED`). */
export type DraftRefusal =
  | 'free_plan_priced'
  | 'duplicate_price'
  | 'price_not_whole_toman'
  | 'price_below_provider_minimum'
  | 'invalid_entitlement_value';

export interface BaseVersion {
  readonly entitlements: ReadonlyArray<{
    readonly key: string;
    readonly kind: string;
    readonly boolValue: boolean | null;
    readonly limitValue: bigint | number | null;
  }>;
  readonly prices: ReadonlyArray<{
    readonly currency: string;
    readonly interval: string;
    readonly amountMinor: bigint | number;
    readonly active: boolean;
    readonly placeholder: boolean;
  }>;
}

export interface DraftSpec {
  readonly entitlements: Partial<Record<EntitlementKey, boolean | number | null>>;
  readonly prices: ReadonlyArray<{
    readonly currency: PlanCurrency;
    readonly interval: PlanPriceInterval;
    readonly amountMinor: number;
    readonly active: boolean;
    readonly placeholder: boolean;
  }>;
}

/**
 * The draft a request asks for: the base version's entitlements with single values overridden,
 * and its prices — or the request's whole price list when it gives one. A price the admin entered
 * is a decided price (`placeholder` false); a copied price keeps its flags. Entitlements unknown to
 * the registry are dropped from the copy (only `ENTITLEMENT_DEFINITIONS` keys are stored).
 */
export function draftSpec(base: BaseVersion | null, input: AdminPlanDraftInput): DraftSpec {
  const entitlements: Partial<Record<EntitlementKey, boolean | number | null>> = {};
  for (const e of base?.entitlements ?? []) {
    if (!Object.hasOwn(ENTITLEMENT_DEFINITIONS, e.key)) continue;
    entitlements[e.key as EntitlementKey] =
      e.kind === 'boolean'
        ? (e.boolValue ?? false)
        : e.limitValue === null
          ? null
          : Number(e.limitValue);
  }
  for (const [key, value] of Object.entries(input.entitlements ?? {})) {
    if (value !== undefined) entitlements[key as EntitlementKey] = value;
  }
  const prices =
    input.prices !== undefined
      ? input.prices.map((p) => ({ ...p, placeholder: false }))
      : (base?.prices ?? []).map((p) => ({
          currency: p.currency as PlanCurrency,
          interval: p.interval as PlanPriceInterval,
          amountMinor: Number(p.amountMinor),
          active: p.active,
          placeholder: p.placeholder,
        }));
  return { entitlements, prices };
}

/**
 * Whether a draft breaks a pricing or entitlement rule, before the database sees it:
 * - the default (`free`) plan is never priced;
 * - one price per currency and interval;
 * - IRR prices are whole Toman (multiples of 10 rials), like coupon amounts;
 * - a price on sale is at least the provider minimum (Zarinpal 10,000 rials, Stripe 50 cents) — a
 *   price below it could never be charged;
 * - each entitlement value fits its kind (boolean flag, or a count ≥ 0 / null = unlimited).
 */
export function draftRefusal(planKey: string, spec: DraftSpec): DraftRefusal | null {
  if (planKey === DEFAULT_PLAN_KEY && spec.prices.length > 0) return 'free_plan_priced';
  for (const [key, value] of Object.entries(spec.entitlements)) {
    const kind = ENTITLEMENT_DEFINITIONS[key as EntitlementKey];
    if (kind === 'boolean' ? typeof value !== 'boolean' : typeof value === 'boolean') {
      return 'invalid_entitlement_value';
    }
  }
  const seen = new Set<string>();
  for (const price of spec.prices) {
    const id = `${price.currency}/${price.interval}`;
    if (seen.has(id)) return 'duplicate_price';
    seen.add(id);
    if (price.amountMinor % COUPON_ROUNDING_UNIT[price.currency] !== 0) {
      return 'price_not_whole_toman';
    }
    if (price.active && price.amountMinor < PROVIDER_MINIMUM_MINOR[price.currency]) {
      return 'price_below_provider_minimum';
    }
  }
  return null;
}

/**
 * A flat, audit-safe summary of a price list: `USD/month 499 on, USD/year 3999 off`. The audit log
 * stores flat scalars only (arrays are dropped by the redaction guard), so lists become one string.
 */
export function priceSummary(
  prices: ReadonlyArray<{
    readonly currency: string;
    readonly interval: string;
    readonly amountMinor: bigint | number;
    readonly active: boolean;
  }>,
): string {
  if (prices.length === 0) return 'none';
  return [...prices]
    .sort((a, b) =>
      `${a.currency}/${a.interval}`.localeCompare(`${b.currency}/${b.interval}`, 'en'),
    )
    .map((p) => `${p.currency}/${p.interval} ${String(p.amountMinor)} ${p.active ? 'on' : 'off'}`)
    .join(', ');
}

/** `habits.active.max=10, ai.coach=true, …` — the audit-safe summary of entitlements. */
export function entitlementSummary(
  entitlements: Partial<Record<string, boolean | number | null>>,
): string {
  const keys = Object.keys(entitlements).sort();
  if (keys.length === 0) return 'none';
  return keys
    .map((k) => `${k}=${entitlements[k] === null ? 'unlimited' : String(entitlements[k])}`)
    .join(', ');
}

/** Draft prices as the DB rows a draft version gets (BigInt minor units). */
export function draftPriceRows(prices: DraftSpec['prices']): {
  currency: PlanCurrency;
  interval: PlanPriceInterval;
  amountMinor: number;
  active: boolean;
  placeholder: boolean;
}[] {
  return prices.map((p) => ({
    currency: p.currency,
    interval: p.interval,
    amountMinor: p.amountMinor,
    active: p.active,
    // A placeholder is never offered (CHECK): a price on sale is a decided one.
    placeholder: p.active ? false : p.placeholder,
  }));
}

/** Webhook statuses of the `problems` filter: stuck / waiting (`received`), `failed`, `dead`. */
export const WEBHOOK_PROBLEM_STATUSES = ['received', 'failed', 'dead'] as const;

/** Statuses of the `failed` payment filter. */
export const FAILED_PAYMENT_STATUSES = ['declined', 'canceled'] as const;
