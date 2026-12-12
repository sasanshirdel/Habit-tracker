/**
 * Owner dashboard metrics (backlog P10-06 part 2, ADR-0090, `docs/admin-dashboard-metrics.md`):
 * the pure, deterministic arithmetic on top of the aggregate rows the dashboard service reads.
 * Every formula here is written out in the definitions document; the unit tests check it on
 * fixtures. Nothing here touches the database, the clock or a user.
 *
 * Money is integer minor units per currency (whole rials for IRR, cents for USD) carried as
 * BigInt and serialised as a decimal string; amounts in different currencies are **never** added.
 */

/** Version of the metric definitions; bump with any change to a formula in the document. */
export const DASHBOARD_DEFINITIONS_VERSION = 1;

/** Longest period the period endpoint accepts (inclusive UTC days). */
export const DASHBOARD_MAX_PERIOD_DAYS = 366;

/** Trailing activity windows (DAU / WAU / MAU), in days ending at the read instant. */
export const ACTIVITY_WINDOWS = { dau: 1, wau: 7, mau: 30 } as const;

/** Subscription states that count as a paying subscriber now (with a paid payment). */
export const PAYING_STATUSES = ['active', 'past_due', 'grace'] as const;

/**
 * Subscription states that count as "still a subscriber" at a past instant for churn: the paying
 * states plus `canceled` (a cancellation keeps the paid period until it ends, ADR-0076).
 */
export const SUBSCRIBER_STATUSES_FOR_CHURN = ['active', 'past_due', 'grace', 'canceled'] as const;

/** Payment statuses of a payment that was paid (a later refund does not undo the attempt). */
export const PAID_PAYMENT_STATUSES = ['succeeded', 'partially_refunded', 'refunded'] as const;
/** Payment statuses that still back a subscription (a full refund does not). */
export const BACKING_PAYMENT_STATUSES = ['succeeded', 'partially_refunded'] as const;
/** Payment statuses of a settled failure. */
export const FAILED_PAYMENT_STATUSES = ['declined', 'canceled'] as const;

export type UnavailableReason =
  /** The product records no data the metric could be computed from. */
  | 'no_source'
  /** The rate's denominator is zero in the period (e.g. no subscribers at its start). */
  | 'no_denominator';

export interface Unavailable {
  readonly status: 'unavailable';
  readonly reason: UnavailableReason;
}

export const unavailable = (reason: UnavailableReason): Unavailable => ({
  status: 'unavailable',
  reason,
});

/** A rate with the counts it came from. `rate` is numerator / denominator rounded to 4 places. */
export type RateMetric =
  | {
      readonly status: 'ok';
      readonly numerator: number;
      readonly denominator: number;
      readonly rate: number;
    }
  | (Unavailable & { readonly numerator: number; readonly denominator: number });

/** numerator / denominator, rounded half-up to 4 decimals; unavailable when the denominator is 0. */
export function rateOf(numerator: number, denominator: number): RateMetric {
  if (!Number.isInteger(numerator) || !Number.isInteger(denominator) || numerator < 0) {
    throw new RangeError('rate counts must be non-negative integers');
  }
  if (denominator <= 0) return { ...unavailable('no_denominator'), numerator, denominator };
  if (numerator > denominator) throw new RangeError('numerator exceeds denominator');
  // Integer arithmetic on ten-thousandths, then half-up: exact for every count below 2^53 / 10^4.
  const scaled = numerator * 10_000;
  const whole = Math.floor(scaled / denominator);
  const rounded = (scaled % denominator) * 2 >= denominator ? whole + 1 : whole;
  return { status: 'ok', numerator, denominator, rate: rounded / 10_000 };
}

/** Integer division of a non-negative BigInt, rounded half-up. */
export function divideHalfUp(value: bigint, divisor: bigint): bigint {
  if (value < 0n || divisor <= 0n)
    throw new RangeError('divideHalfUp needs value ≥ 0, divisor > 0');
  const quotient = value / divisor;
  return (value % divisor) * 2n >= divisor ? quotient + 1n : quotient;
}

export type BillingInterval = 'month' | 'year' | 'lifetime';

/**
 * One aggregate row of current paying subscribers: subscribers grouped by the currency and
 * interval of their **latest backing payment**, with the sum of those payments' amounts.
 * `interval` null = the payment predates `payments.billing_interval` (unknown).
 */
export interface SubscriberRevenueGroup {
  readonly currency: string;
  readonly interval: BillingInterval | null;
  readonly subscribers: number;
  readonly amountMinor: bigint;
}

export interface CurrencyRevenue {
  readonly currency: string;
  /** Subscribers whose latest backing payment is monthly or yearly in this currency. */
  readonly recurringSubscribers: number;
  /** Σ monthly + round_half_up(Σ yearly / 12), minor units. */
  readonly mrrMinor: string;
  /** 12 × Σ monthly + Σ yearly, minor units (exact; not 12 × the rounded MRR). */
  readonly arrMinor: string;
  /** Lifetime purchases: paying, but not recurring revenue. */
  readonly lifetimeCustomers: number;
  /** Subscribers whose payment has no recorded interval: left out of MRR / ARR. */
  readonly unknownIntervalSubscribers: number;
}

/**
 * MRR / ARR per currency from the subscriber groups (definitions §4.2). Currencies are sorted by
 * code so the answer is deterministic; a currency appears when it has any paying subscriber.
 */
export function recurringRevenue(groups: readonly SubscriberRevenueGroup[]): CurrencyRevenue[] {
  const by = new Map<
    string,
    { month: bigint; year: bigint; recurring: number; lifetime: number; unknown: number }
  >();
  for (const group of groups) {
    if (group.subscribers < 0 || group.amountMinor < 0n) {
      throw new RangeError('subscriber groups must be non-negative');
    }
    const entry = by.get(group.currency) ?? {
      month: 0n,
      year: 0n,
      recurring: 0,
      lifetime: 0,
      unknown: 0,
    };
    switch (group.interval) {
      case 'month':
        entry.month += group.amountMinor;
        entry.recurring += group.subscribers;
        break;
      case 'year':
        entry.year += group.amountMinor;
        entry.recurring += group.subscribers;
        break;
      case 'lifetime':
        entry.lifetime += group.subscribers;
        break;
      default:
        entry.unknown += group.subscribers;
    }
    by.set(group.currency, entry);
  }
  return [...by.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([currency, e]) => ({
      currency,
      recurringSubscribers: e.recurring,
      mrrMinor: (e.month + divideHalfUp(e.year, 12n)).toString(),
      arrMinor: (e.month * 12n + e.year).toString(),
      lifetimeCustomers: e.lifetime,
      unknownIntervalSubscribers: e.unknown,
    }));
}

/** Churn over a period from the subscriber counts at its start and the churned among them. */
export function churnRate(subscribersAtStart: number, churned: number): RateMetric {
  return rateOf(churned, subscribersAtStart);
}

/**
 * Payment success rate (definitions §4.6): paid (succeeded, later refunded or partly refunded)
 * over paid + failed (declined, canceled) among payments **created** in the period; pending
 * payments are left out of both (they are reported separately).
 */
export function paymentSuccessRate(counts: {
  readonly paid: number;
  readonly failed: number;
}): RateMetric {
  return rateOf(counts.paid, counts.paid + counts.failed);
}

/** A UTC day `YYYY-MM-DD` → its first instant. */
export function utcDayStart(day: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) throw new RangeError(`not a day: ${day}`);
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  if (date.toISOString().slice(0, 10) !== day) throw new RangeError(`not a day: ${day}`);
  return date;
}

export const utcDayOf = (instant: Date): string => instant.toISOString().slice(0, 10);

const DAY_MS = 86_400_000;

/** The inclusive UTC days of `[from, to]` as `YYYY-MM-DD`. */
export function utcDaysBetween(from: string, to: string): string[] {
  const start = utcDayStart(from).getTime();
  const end = utcDayStart(to).getTime();
  const days: string[] = [];
  for (let t = start; t <= end; t += DAY_MS) days.push(new Date(t).toISOString().slice(0, 10));
  return days;
}

/** A period of inclusive UTC days as the half-open instant range `[startsAt, endsAt)`. */
export function periodRange(from: string, to: string): { startsAt: Date; endsAt: Date } {
  return { startsAt: utcDayStart(from), endsAt: new Date(utcDayStart(to).getTime() + DAY_MS) };
}

/** Per-day counts with the missing days filled with zero, oldest first. */
export function fillDailySeries(
  from: string,
  to: string,
  rows: readonly { readonly day: string; readonly count: number }[],
): { day: string; count: number }[] {
  const counts = new Map(rows.map((r) => [r.day, r.count]));
  return utcDaysBetween(from, to).map((day) => ({ day, count: counts.get(day) ?? 0 }));
}

/** The default period: the 30 UTC days ending today (today included, so far). */
export function defaultPeriod(now: Date): { from: string; to: string } {
  return { from: utcDayOf(new Date(now.getTime() - 29 * DAY_MS)), to: utcDayOf(now) };
}
