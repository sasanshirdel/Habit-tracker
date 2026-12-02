/**
 * AI status (backlog P7-01, ADR-0061): whether AI features can run on this deployment. Carries no
 * key, model or configuration detail beyond the provider id (`none` = AI off).
 */
export interface AiStatusResponse {
  /** False with the `none` provider (the production default until the owner picks a provider). */
  enabled: boolean;
  /** Provider id from the server config (`none`, `fake`; a vendor id once one is added). */
  provider: string;
}

/** `used` of `limit` in one period (P7-02, ADR-0062). `used` may pass `limit` by one call's overrun. */
export interface AiUsageAmount {
  used: number;
  limit: number;
}

/** One quota period: the user's local day, or the month of their calendar. */
export interface AiUsagePeriod {
  /** First and last local date (`YYYY-MM-DD`, Gregorian) of the period. */
  start: string;
  end: string;
  /** Instant (ISO 8601 UTC) the counters start again: local midnight after `end`. */
  resetsAt: string;
  requests: AiUsageAmount;
  tokens: AiUsageAmount;
}

/**
 * Answer of `GET /ai/usage` (P7-02, ADR-0062): the signed-in user's AI usage against their limits
 * for today and this month, in their time zone and calendar. No cost or price is shown to users.
 */
export interface AiUsageResponse {
  /** Same as `AiStatusResponse.enabled`. */
  enabled: boolean;
  timeZone: string;
  calendar: 'gregorian' | 'solar_hijri';
  today: AiUsagePeriod;
  month: AiUsagePeriod;
  /** Requests allowed per minute (across devices). */
  ratePerMinute: number;
}

/** The limit a `AI_QUOTA_EXCEEDED` error reports. */
export type AiLimitName = 'daily_requests' | 'daily_tokens' | 'monthly_requests' | 'monthly_tokens';

/**
 * `details` of the AI errors (`AI_RATE_LIMITED`, `AI_QUOTA_EXCEEDED`, `AI_BUDGET_EXHAUSTED`,
 * `AI_UNAVAILABLE`, `AI_CONTENT_BLOCKED`). `retryAfterSeconds` matches the `Retry-After` header.
 */
export interface AiErrorDetails {
  retryAfterSeconds?: number;
  limit?: AiLimitName;
  resetsAt?: string;
  /** Machine-readable cause of `AI_UNAVAILABLE`, e.g. `disabled`, `rate_limiter_unavailable`, `AI_TIMEOUT`. */
  reason?: string;
}
