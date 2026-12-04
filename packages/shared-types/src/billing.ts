/**
 * Plans and entitlements (backlog P9-01, ADR-0074). A plan (`free`, `pro`) has immutable
 * versions; each version grants entitlements and may carry prices. No payment provider exists
 * (ROADMAP decision #64): nothing here buys, charges or renews anything.
 */

/**
 * Every entitlement the product knows (PRD §3.14). `boolean` = a feature flag; `limit` = a count,
 * where `null` means unlimited. A key missing from a version resolves to `false` / `0` (closed).
 */
export const ENTITLEMENT_DEFINITIONS = {
  'habits.active.max': 'limit',
  'goals.active.max': 'limit',
  'ai.coach': 'boolean',
  'ai.monthly_requests': 'limit',
  'ai.monthly_tokens': 'limit',
  'analytics.advanced': 'boolean',
  'journal.advanced': 'boolean',
  'planning.advanced': 'boolean',
  integrations: 'boolean',
  'export.advanced': 'boolean',
  accountability: 'boolean',
} as const satisfies Record<string, EntitlementKind>;

export type EntitlementKind = 'boolean' | 'limit';
export type EntitlementKey = keyof typeof ENTITLEMENT_DEFINITIONS;
export type BooleanEntitlementKey = {
  [K in EntitlementKey]: (typeof ENTITLEMENT_DEFINITIONS)[K] extends 'boolean' ? K : never;
}[EntitlementKey];
export type LimitEntitlementKey = {
  [K in EntitlementKey]: (typeof ENTITLEMENT_DEFINITIONS)[K] extends 'limit' ? K : never;
}[EntitlementKey];
export const ENTITLEMENT_KEYS = Object.keys(ENTITLEMENT_DEFINITIONS) as EntitlementKey[];

/**
 * `details` of a 403 `ENTITLEMENT_REQUIRED` (a boolean entitlement is off: `limit` and `current`
 * are null) or `ENTITLEMENT_LIMIT` (a count limit is reached: `limit` is the plan's maximum and
 * `current` the count that would be exceeded) — backlog P9-02, ADR-0075. Never retried as is: the
 * same request fails the same way until the plan or the count changes.
 */
export interface EntitlementErrorDetails {
  key: EntitlementKey;
  limit: number | null;
  current: number | null;
}

/** Prices are integer minor units of one currency, never converted or mixed. */
export const PLAN_CURRENCIES = ['IRR', 'USD'] as const;
export type PlanCurrency = (typeof PLAN_CURRENCIES)[number];
/** Digits after the point of one minor unit: IRR is stored in rials (Toman = rials ÷ 10). */
export const PLAN_CURRENCY_MINOR_DIGITS: Readonly<Record<PlanCurrency, number>> = {
  IRR: 0,
  USD: 2,
};
export const PLAN_PRICE_INTERVALS = ['month', 'year', 'lifetime'] as const;
export type PlanPriceInterval = (typeof PLAN_PRICE_INTERVALS)[number];

export const PLAN_VERSION_STATUSES = ['draft', 'published', 'retired'] as const;
export type PlanVersionStatus = (typeof PLAN_VERSION_STATUSES)[number];
/**
 * Subscription lifecycle states (P9-03, ADR-0076). An assignment row is the user's subscription.
 * `trial`, `active`, `past_due`, `grace`, `suspended` are live (at most one per user); `canceled`
 * keeps its plan until the period end; `expired` and `refunded` are over.
 */
export const PLAN_ASSIGNMENT_STATUSES = [
  'trial',
  'active',
  'past_due',
  'grace',
  'canceled',
  'suspended',
  'expired',
  'refunded',
] as const;
export type PlanAssignmentStatus = (typeof PLAN_ASSIGNMENT_STATUSES)[number];
/** At most one assignment per user is in one of these (partial unique index). */
export const LIVE_PLAN_ASSIGNMENT_STATUSES = [
  'trial',
  'active',
  'past_due',
  'grace',
  'suspended',
] as const satisfies readonly PlanAssignmentStatus[];
/**
 * How a period is renewed (P9-03, ADR-0076). `manual`: the user pays for each period (the only
 * mode possible without recurring billing, e.g. Iranian gateways); `auto`: reserved for a future
 * provider that renews by itself.
 */
export const PLAN_RENEWAL_MODES = ['manual', 'auto'] as const;
export type PlanRenewalMode = (typeof PLAN_RENEWAL_MODES)[number];
/** Lifecycle events (P9-03, ADR-0076); the transition table lives in the API's billing module. */
export const SUBSCRIPTION_EVENTS = [
  'start_trial',
  'activate',
  'admin_grant',
  'renew',
  'payment_failed',
  'period_ended',
  'recover',
  'cancel',
  'resume',
  'suspend',
  'reinstate',
  'expire',
  'refund',
] as const;
export type SubscriptionEvent = (typeof SUBSCRIPTION_EVENTS)[number];
/** Who caused a lifecycle event; `future_provider` is reserved (no provider exists). */
export const SUBSCRIPTION_EVENT_SOURCES = ['system', 'job', 'admin', 'future_provider'] as const;
export type SubscriptionEventSource = (typeof SUBSCRIPTION_EVENT_SOURCES)[number];
/** Interim lengths (ROADMAP decision #66): days of grace after a period ends, default trial. */
export const SUBSCRIPTION_GRACE_DAYS = 7;
export const SUBSCRIPTION_TRIAL_DAYS = 14;
export const PLAN_ASSIGNMENT_SOURCES = ['default', 'admin', 'future_provider'] as const;
export type PlanAssignmentSource = (typeof PLAN_ASSIGNMENT_SOURCES)[number];

/** The key of the plan everyone without a current assignment is on. */
export const DEFAULT_PLAN_KEY = 'free';

export interface PlanNames {
  en: string;
  fa: string;
}

/** One entitlement: `enabled` for a boolean, `limit` for a count (`null` = unlimited). */
export interface PlanEntitlementView {
  key: string;
  kind: EntitlementKind;
  enabled: boolean | null;
  limit: number | null;
}

export interface PlanPriceView {
  currency: PlanCurrency;
  /** Integer minor units (IRR: rials, USD: cents). */
  amountMinor: number;
  interval: PlanPriceInterval;
}

/** One plan as the catalog shows it: its current published version. */
export interface CatalogPlan {
  key: string;
  names: PlanNames;
  version: number;
  entitlements: PlanEntitlementView[];
  /** Offered prices only (active, not placeholders); empty until the owner sets prices. */
  prices: PlanPriceView[];
}

/** `GET /plans`. */
export interface PlanCatalog {
  plans: CatalogPlan[];
}

/** The assignment behind the user's plan; `null` = the default (free) plan. */
export interface PlanAssignmentView {
  status: PlanAssignmentStatus;
  source: PlanAssignmentSource;
  startsAt: string;
  /** End of the current period; null = open-ended. */
  endsAt: string | null;
  /** `manual` or `auto` renewal (P9-03). */
  renewal: PlanRenewalMode;
  /** `past_due` / `grace`: when the plan is lost unless renewed; otherwise null. */
  graceEndsAt: string | null;
}

/** `GET /account/plan`. */
export interface AccountPlan {
  plan: { key: string; names: PlanNames; version: number } | null;
  assignment: PlanAssignmentView | null;
  entitlements: PlanEntitlementView[];
  usage: { activeHabits: number; activeGoals: number };
}
