# ADR-0062: AI usage, quotas, rate limits and cost controls: one `AiGateway`, a PostgreSQL ledger and counters, a Redis rate limit

- **Status:** Accepted (P7-02). Every limit, price and default is interim (ROADMAP decision #52).
- **Date:** 2026-12-03

## Context

Backlog P7-02 (#64), PRD §3.8 "AI Coach" (token tracking, usage limits, rate limiting) and §8
(`AIUsageRecord`): requests over quota must be refused with clear errors, AI calls must be
abuse-proof, and the operator needs a cost ceiling. ADR-0061 (P7-01) built the provider layer
(`@habit/ai`: `createAiProvider` with retries, timeouts, a per-process circuit breaker, typed
errors and token usage in every result). **No AI provider is chosen** (ROADMAP #51), so only the
`fake` and `none` providers exist. Plans and entitlements arrive in Phase 9, and admin views
in Phase 10.

## Decision

### 1. One gateway

Product code never calls `AiProvider` directly. It calls
`AiGateway.run({ userId, feature, requestId?, prompt?, estimatedTokens? }, (provider) => …)`
(API module `ai`, exported). The gateway enforces these steps in order:

1. **Availability.** The `none` provider answers 503 `AI_UNAVAILABLE` (`reason: disabled`) and
   records nothing.
2. **Budget kill switch.** This is a global cap per UTC month, `AI_BUDGET_MONTHLY_MICROS`, in
   integer micro-units of `AI_COST_CURRENCY`. Unset means no cap; `0` refuses every call. A cheap
   read refuses once the cap is spent, and the reservation re-checks it atomically. The refusal is
   503 `AI_BUDGET_EXHAUSTED`, with `resetsAt` set to the next UTC month and `Retry-After`.
3. **Rate limit.** `AI_RATE_LIMIT_PER_MINUTE` per user is counted on the platform's Redis
   fixed-window counter (`RedisRateLimitStore`, key `ai:user:<id>` under `RATE_LIMIT_PREFIX`), so
   every API and worker process shares it. The refusal is 429 `AI_RATE_LIMITED` with
   `retryAfterSeconds` and `Retry-After`. **Redis unreachable means fail closed**: 503
   `AI_UNAVAILABLE` (`reason: rate_limiter_unavailable`). An AI call costs money and an outage
   must not turn into unmetered spend, unlike the platform's `default` class, which fails open.
4. **Quota reservation** (§2). The refusal is 429 `AI_QUOTA_EXCEEDED` with `limit`
   (`daily_requests` | `daily_tokens` | `monthly_requests` | `monthly_tokens`), `resetsAt` (the
   local midnight that ends the period) and `Retry-After`.
5. **The call, then settlement.** The ledger row gets the outcome, actual tokens, cost and
   latency. The counters move by the difference between actual and reserved values.

Provider errors map to 503 `AI_UNAVAILABLE`, with `details.reason` set to the `AI_*` code and
`Retry-After` when the provider gave one. `AI_CONTENT_BLOCKED` maps to 422 `AI_CONTENT_BLOCKED`.
A reused `requestId` is refused with 409 `IDEMPOTENCY_KEY_REUSED`, so a retried client request is
never counted or charged twice. The five new codes are in `API_ERROR_CODES` (OpenAPI
`ApiErrorCode`, localised in fa and en). The exception filter now sets `Retry-After` for any
429/503 `ApiException` whose details carry `retryAfterSeconds`.

### 2. Reservations are atomic in PostgreSQL

`ai_usage_counters` holds one row per user, period (`day` | `month`) and period start, with
`requests` and `tokens`. The default estimate comes from `AI_RESERVE_TOKENS` (2,000) or the
caller's `estimatedTokens`. Reserving it is one transaction that:

1. inserts the ledger row (`status = reserved`, with the request id and the three period keys);
2. runs a **conditional upsert** on the day row, then the month row:
   `INSERT … ON CONFLICT DO UPDATE SET requests = requests + 1, tokens = tokens + n WHERE requests + 1 <= limit AND tokens + n <= limit RETURNING`.
   PostgreSQL re-evaluates the `WHERE` against the newest row version under the row lock, so any
   number of concurrent reservations from any number of processes cannot pass a limit. An empty
   `RETURNING` rolls the transaction back as a refusal. A first row is a plain insert, so the
   call alone is checked against the limits beforehand;
3. runs the same conditional upsert on `ai_budget_counters` for the cost estimate. The estimate is
   priced at the model's higher per-token price.

The lock order (day, month, budget) is the same in every path. Settlement updates the row only
while it is still `reserved`, so settling twice changes nothing.

**Reconciliation.** The counters move by `actual − reserved` tokens and cost, against the periods
stored on the ledger row. A call that ends after midnight therefore settles against the day it
was reserved in. **A failed call refunds its tokens and cost but keeps the request counted**:
failures still use provider capacity and could be used to probe, and the request limit is the
abuse limit. Actual usage may pass a token limit by one call's overrun; the next reservation is
then refused.

Redis was considered for the quota counters (`INCRBY` with Lua). We chose PostgreSQL for
correctness: the counters commit in the same transaction as the ledger row, and they survive a
Redis flush. Redis stays for the short-lived per-minute window.

### 3. Periods

The **daily and monthly quotas follow the user**: the local day in their profile time zone, and
the month of their calendar (Gregorian, or a Solar Hijri month of 29 to 31 days), computed with
`@habit/habit-engine` (`localDateAt`, `periodContaining`). Each period ends at the next local
midnight (`zonedInstant`, DST-safe: a 23- or 25-hour day ends at the real local midnight). The
**budget follows the UTC month**, because it is the operator's money. Changing time zone or
calendar starts counting in the new period's row. This is bounded: a time zone change moves
"today" by at most a day, and only two calendars exist, so a user gains at most one extra day's
or month's allowance. That is accepted while the daily limit caps abuse.

### 4. Cost in integer micro-units

`@habit/ai` `usage.ts` has a price table per provider and model (`*` matches any model). Prices
are micro-units per million tokens. A call costs `ceil((in × pIn + out × pOut) / 10⁶)` micros,
computed exactly as a safe integer and rounded up, so cost is never under-counted. **`fake` has a
nominal price** ($0.10 / $0.40 per million tokens), so cost accounting and the budget run end to
end in development and CI without spending anything. `none` is free. An unknown provider or model
is priced at 0 and flagged `priceKnown: false` on the usage hook.
`AI_PRICE_INPUT_MICROS_PER_MTOK` and `AI_PRICE_OUTPUT_MICROS_PER_MTOK` override the price of the
configured model, and must be set together. **Users never see cost:** `GET /ai/usage` returns
requests and tokens only.

### 5. Limits and entitlements

The per-user limits come from env: `AI_QUOTA_DAILY_REQUESTS` (50), `AI_QUOTA_DAILY_TOKENS`
(100,000), `AI_QUOTA_MONTHLY_REQUESTS` (1,000), `AI_QUOTA_MONTHLY_TOKENS` (1,000,000) and
`AI_RATE_LIMIT_PER_MINUTE` (10). They are the same for every user: the entitlements stub until
plans exist (Phase 9), when the gateway's policy becomes per plan. The settings are validated in
the shared API and worker env schema.

### 6. Ledger, privacy and export

`ai_usage_events` has a direct `user_id` FK with cascade. Each row holds the feature key (CHECK:
`coach_chat`, `goal_breakdown`, `weekly_plan`, `review_summary`), provider, model, prompt key and
version, reserved, input, output and total tokens, reserved and settled cost in micros with
currency, status (`reserved` | `succeeded` | `failed` | `blocked_quota` | `blocked_rate` |
`blocked_budget`), an `AI_*` error code, latency, the quota day, month and budget month, and
created and completed times. **It never holds a prompt, a model answer or tool arguments; there
is no column for them.** Refusals are recorded too (no request id, no counters), since they show
abuse.

- **Export:** the new `ai` section lists the ledger (`usageEvents`, metadata only).
  `ai_usage_counters` is excluded as derived totals.
- **Account deletion:** both tables cascade. No anonymised aggregate is kept per user.
  `ai_budget_counters` holds only global monthly totals (system table, privacy-test allowlist), so
  spend history survives without user data.

### 7. Observability

Every outcome goes to an `AiUsageSink`. The default sink writes one structured log line
`ai usage` (feature, status, provider, model, code, tokens, cost, latency, priceKnown), with no
user id and no content. It is the hook a metrics exporter or the Phase 10 admin views replace.
There is no admin route yet: no admin identity exists.

### 8. API

`GET /ai/usage` (signed in, rate-limit class `default`) returns `{ enabled, timeZone, calendar,
today, month, ratePerMinute }`. `today` and `month` each carry `start`, `end`, `resetsAt`,
`requests { used, limit }` and `tokens { used, limit }`. OpenAPI components: `AiUsage`,
`AiUsagePeriod`, `AiUsageAmount`. `GET /ai/status` is unchanged. There is no web UI yet (a
Settings usage meter comes with the first AI feature, P7-03).

## Consequences

- Every future AI feature gets quotas, rate limiting, cost and a ledger by calling one method. A
  feature that bypasses the gateway is a review error.
- The budget row is one hot row per month: every reservation and settlement updates it inside a
  short transaction. This is fine at current scale. If it becomes contended, shard it per
  process, or move the budget to a soft check with periodic aggregation.
- A process crash between reservation and settlement leaves a `reserved` row whose estimate keeps
  counting until the period ends. That is conservative (it never under-counts). A sweeper that
  settles stale reservations is a follow-up.
- Every refused attempt writes a ledger row, per-minute refusals included. The route-level
  rate-limit class of the calling route (`default`, per user) bounds how fast a client can
  produce them.
- With Redis down, AI is off (fail closed), while the rest of the app keeps working.

## Alternatives considered

- **Counters in Redis only** (`INCRBY` + TTL): faster, but they can be lost on a flush and
  cannot be committed with the ledger row. Rejected for quotas, kept for the per-minute window.
- **`SELECT … FOR UPDATE` on a counters row, then update**: the same correctness with two round
  trips. The conditional upsert does it in one statement and creates the row on first use.
- **Summing the ledger per request** instead of counters: always exact, but costs O(rows) on
  every call and needs a serialisable transaction or an advisory lock.
- **Fail open when Redis is down**: better availability, but unmetered spend during an outage.
  Rejected for AI.
- **Showing users their cost**: rejected for now (prices are interim and the currency may not
  be theirs). Usage is shown as requests and tokens.
