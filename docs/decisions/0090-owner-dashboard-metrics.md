# ADR-0090: Owner dashboard metrics — aggregate reads on demand, billing interval on payments

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

PRD §3.15 and §16 ask for an owner dashboard (users, actives, registrations, paying customers,
MRR / ARR, churn, conversion, payment success, AI usage and cost, health) with "clearly defined
calculation rules" and no fabricated numbers. Backlog P10-06 (#92) splits it: part 1 (ADR-0089)
built the console; part 2 is the metrics. The permission exists already (`dashboard.read`, held by
every admin role, no step-up — ADR-0086). Two gaps: the source tables belong to several modules
(identity, habits, billing, AI), and a payment did not record which price interval it bought, so
monthly recurring revenue could not be computed from stored data.

## Decision

1. **Aggregate reads on demand, no cache or snapshot table.** `AdminDashboardService` in the admin
   module runs read-only SQL aggregates (`$queryRaw`) on each request and returns counts, sums and
   rates only. The admin module reads the other areas' tables directly for these aggregates (it
   does not call their services, which are per-user): a deliberate, read-only exception scoped to
   this service. Data volume today is small; a materialised snapshot (like ADR-0055's per-user
   analytics snapshots) can be added behind the same endpoints when reads get slow.
2. **Endpoints** `GET /api/v1/admin/dashboard/overview` (as of now), `/period?from&to` (inclusive
   UTC days, ≤ 366, not after today, default the last 30 days) and `/health`; `dashboard.read`, no
   step-up, not in OpenAPI (ADR-0005), pinned by the route-guards test.
3. **Definitions** in `docs/admin-dashboard-metrics.md`, versioned by `definitionsVersion`; the
   arithmetic (rates rounded half-up to 4 places, MRR / ARR per currency in BigInt, never summing
   currencies) is pure and unit-tested on fixtures.
4. **`payments.billing_interval`** (`month` | `year` | `lifetime`, nullable, CHECK) — additive
   migration `20270113090000_admin_dashboard_metrics`; checkout writes the interval bought, a
   provider renewal copies it from the subscription's initial payment. Older rows stay NULL and are
   reported as "interval unknown", outside MRR / ARR (no backfill guess).
5. **Indexes** on `created_at` of `users`, `habit_check_ins`, `payments`, `ai_usage_events` for the
   period scans (same migration).
6. **Unavailable is explicit**: metrics without source data (acquisition channel, onboarding
   completion) and rates with a zero denominator are returned as `status: "unavailable"` with a
   reason; the console shows "Not available".
7. **No small-count suppression** (aggregates of the whole population for MFA-verified admins);
   owner to confirm (ROADMAP decision #80).

## Alternatives considered

- **Nightly materialised business snapshots** — faster reads, but stale numbers, a new job and
  table, and a second copy of the definitions; not needed at current volume.
- **Deriving the interval** from `period_ends_at − created_at` or by matching amounts to
  `plan_prices` — wrong for early renewals (the period extends from the old end) and for coupons;
  rejected as guessing.
- **Calling each module's public service** — those services are per-user and would need new
  cross-user aggregate methods in four modules for one read-only consumer.
- **Separate permissions for financial metrics** (e.g. `dashboard.revenue.read`) — the matrix is
  ADR-0086's and every role holds `dashboard.read`; asked as an owner question instead.

## Consequences

- One service knows the shape of several modules' tables; a schema change there must keep its
  queries (and the integration fixture) passing.
- Every dashboard read costs a handful of aggregate queries; fine now, revisit with a snapshot
  table if the overview gets slow.
- MRR excludes subscribers whose payment predates the interval column until they renew.
- Follow-up: admin Playwright journey (bootstrap → enrol → sign-in → MFA → dashboard), more PRD §16
  metrics (activation, retention, ARPPU, AI cost per user / plan), owner decisions #80.
