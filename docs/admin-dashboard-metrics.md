# Owner dashboard metrics — definitions

Exact definitions of the business metrics the admin console's overview shows (backlog P10-06
part 2, issue #92, [ADR-0090](decisions/0090-owner-dashboard-metrics.md), PRD §3.15 and §16). They
are computed by deterministic server code — SQL aggregates in
`apps/api/src/modules/admin/admin-dashboard.service.ts` and the pure arithmetic in
`admin-dashboard-metrics.ts` — and served by `GET /api/v1/admin/dashboard/{overview,period,health}`
(`dashboard.read`, no step-up). Nothing is stored, cached or estimated: every read recomputes from
the source tables. A metric whose source data the product does not record is returned as
**unavailable**, never as zero or a guess. Definitions version: **1**
(`DASHBOARD_DEFINITIONS_VERSION`, returned as `definitionsVersion`; bump it with any change below).

The unit tests (`admin-dashboard-metrics.test.ts`) check the arithmetic on fixtures and the
integration test (`test/admin-dashboard.int.test.ts`) checks the SQL against a hand-worked fixture
month (January 2020) and as-of-now deltas.

## 1. Conventions

- **Time is UTC.** A period is a range of inclusive UTC calendar days `from`–`to`, read as the
  half-open instant range `[from 00:00:00Z, to+1 00:00:00Z)`, cut at the read instant when it has
  not ended (`period.endsAt` says which). At most 366 days; `to` may not be after today (UTC);
  default: the 30 days ending today.
- **Accounts.** An account is a `users` row. **Deleted** = `deleted_at` set (waiting for the
  purge, P2-10); deleted accounts are left out of every as-of-now metric. Purged accounts no
  longer exist, so historical counts (registrations, conversion) cannot include them.
- **Money** is integer minor units per currency (`IRR` in whole rials, `USD` in cents; AI cost in
  micro-units, 10⁻⁶) sent as decimal strings. **Amounts in different currencies are never added
  or converted**; each currency is reported on its own.
- **Rates** are `numerator / denominator`, rounded half-up to 4 decimals, always sent with both
  counts. A zero denominator gives `status: "unavailable", reason: "no_denominator"` — never 0 %.
- **Paid payment** = `payments.status` ∈ {`succeeded`, `partially_refunded`, `refunded`} (the
  money was taken; a later refund does not undo the attempt). **Backing payment** = `succeeded`
  or `partially_refunded` (still pays for a subscription). **Failed payment** = `declined` or
  `canceled`. A payment's **paid time** is `COALESCE(settled_at, created_at)`.
- **Non-free subscription** = a `user_plan_assignments` row whose plan version belongs to a plan
  with key ≠ `free`. States follow the lifecycle of ADR-0076.

## 2. Users (`GET overview`, as of now)

| Metric                  | Definition                                                       |
| ----------------------- | ---------------------------------------------------------------- |
| `users.total`           | accounts with `deleted_at IS NULL`                               |
| `users.pendingDeletion` | accounts with `deleted_at` set (not in `total`)                  |
| `users.active.dau`      | distinct non-deleted accounts **active** in `(now − 1 day, now]` |
| `users.active.wau`      | … in `(now − 7 days, now]`                                       |
| `users.active.mau`      | … in `(now − 30 days, now]`                                      |

**Active** = the account made a signed-in request (`user_sessions.last_used_at`, refreshed on use
by the session touch, ADR-0023) **or** recorded a habit check-in (`habit_check_ins.created_at`) in
the window. The windows trail the read instant (not calendar days): `last_used_at` keeps only the
latest use of a session, so only "active since" questions can be answered exactly. Sessions that
ended more than 30 days ago are purged (ADR-0026), which does not affect a ≤ 30-day window.

## 3. Subscriptions (`GET overview`, as of now)

- `subscriptions.byStatus[s]` — non-free subscriptions of non-deleted accounts in live state `s` ∈
  {`trial`, `active`, `past_due`, `grace`, `suspended`}.
- **Paying subscriber** — a non-deleted account with a non-free subscription in `active`,
  `past_due` or `grace` **and** at least one backing payment. `subscriptions.paying` counts them.
- `subscriptions.unpaid` — accounts in those states with **no** backing payment (granted by an
  admin or before any payment), so never counted as revenue.

## 4. Revenue and period metrics

### 4.1 Latest backing payment

For each paying subscriber, the backing payment with the latest paid time (ties by id). Its
`currency`, `billing_interval` and `amount_minor` (the amount charged, after any coupon; partial
refunds are not subtracted) define the subscriber's contribution. `billing_interval` is recorded
by checkout from the price bought and copied from the initial payment for provider renewals
(migration `20270113090000_admin_dashboard_metrics`); payments written before that migration have
no interval.

### 4.2 MRR and ARR (per currency)

Per currency `c`, with `M_c` = Σ amount of subscribers whose interval is `month` and `Y_c` = Σ of
those with `year`:

- `mrrMinor = M_c + round_half_up(Y_c / 12)` (rounded once per currency, not per subscriber)
- `arrMinor = 12 × M_c + Y_c` (exact; so ARR is not always 12 × the rounded MRR)
- `recurringSubscribers` = subscribers with `month` or `year`
- `lifetimeCustomers` = subscribers whose latest backing payment is `lifetime` — paying, but not
  recurring revenue (left out of MRR / ARR)
- `unknownIntervalSubscribers` = subscribers whose payment has no recorded interval — left out of
  MRR / ARR instead of guessed

A currency appears only when it has a paying subscriber. Past-due and grace subscribers stay in
MRR until their subscription expires (dunning).

### 4.3 Registrations (`GET period`)

`registrations.total` = `users` rows with `created_at` in the period (soft-deleted ones included —
they did register); `registrations.daily` = the same per UTC day, every day of the period present
(zero-filled).

### 4.4 Subscriber churn (`GET period`)

**Subscriber at instant `t`**: an account whose newest `subscription_events` row with
`occurred_at < t` (across all its subscriptions; ties by id) left a non-free subscription in
`active`, `past_due`, `grace` or `canceled` (a cancellation keeps the paid period until it ends,
ADR-0076), and which has a paid payment with paid time `< t`. Trials and granted subscriptions are
not subscribers.

- `subscribersAtStart` = subscribers at the period start; `subscribersAtEnd` = at its end (or now)
- **churned** = subscribers at the start who are not subscribers at the end (expired, refunded,
  suspended, or moved to free)
- `churn = churned / subscribersAtStart` (logo churn; a subscriber who leaves and returns within
  the period is not churned). Revenue churn is not computed.

### 4.5 Free → paid conversion (`GET period`)

- **Cohort** = accounts registered in the period.
- **Converted** = cohort accounts with a paid payment whose paid time is before the period end.
- `conversion = converted / cohort`.
- `newPayingCustomers` = accounts whose **first** paid payment has its paid time in the period
  (registered any time).

### 4.6 Payments (`GET period`)

Over payments **created** in the period: `successRate = paid / (paid + failed)`; `pending` (still
`pending`) is left out of both and reported on its own. The same per provider (`byProvider`).
`paidMinor` = Σ `amount_minor` of the paid ones per currency (gross); `refundedMinor` = Σ
`refunded_minor` recorded on them so far, per currency.

### 4.7 AI usage and cost (`GET period`)

Over `ai_usage_events` created in the period (ADR-0062; metadata only, no prompt or answer):

- `requests` = all rows; `succeeded`, `failed`; `blocked` = `blocked_quota` + `blocked_rate` +
  `blocked_budget` (refused before any provider call); `users` = distinct accounts
- tokens (`input`, `output`, `total`) and `costMicros` per currency = sums over **settled** calls
  (`succeeded`, `failed`); a `reserved` row still holds an estimate and is left out
- `errorRate = failed / (succeeded + failed)`
- `providers` = provider ids seen. Costs are the gateway's price-table estimates; with the `fake`
  provider they are nominal (the console says so).

## 5. Health (`GET health`)

- `database`, `redis` — `up` / `down`, the same time-bounded checks as `/health/ready`.
- `webhookBacklog` — `payment_webhook_events` in `received` or `failed` (waiting for processing or a
  retry); `webhookDeadLast7Days` — `dead` ones received in the last 7 days;
  `paymentsPendingOverOneHour` — payments still `pending` an hour after creation. `null` when the
  database is down.

## 6. Not available (no source data)

| PRD metric (§16)                            | Why                                                       |
| ------------------------------------------- | --------------------------------------------------------- |
| Registration sources, conversion by channel | no acquisition source is recorded at registration         |
| Onboarding completion                       | onboarding progress is kept on the device only (ADR-0038) |

Returned in `overview.unavailable` with `reason: "no_source"`. Not built yet (data exists, follow-up
on owner request): first habit creation / completion, retention cohorts, average revenue per paying
customer, cost per active user / per plan, feature usage.

## 7. Privacy

Only aggregates leave the API: counts, sums and rates over the whole population or by currency /
provider. No user id, address, name, habit, journal or AI content is read into a response. **No
small-count suppression** is applied: the figures are business totals visible only to signed-in,
MFA-verified admins whose role holds `dashboard.read`, and there are no breakdowns by user
attribute (ROADMAP decision #80 (4) asks the owner to confirm).
