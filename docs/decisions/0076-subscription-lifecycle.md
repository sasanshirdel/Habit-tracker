# ADR-0076: Subscription lifecycle — a pure state machine, an audited history and an hourly scan; no payment provider

- **Status:** Accepted
- **Date:** 2026-12-04
- **Backlog:** P9-03 (#79). Builds on P9-01 (#77, ADR-0074: plans, `user_plan_assignments`) and
  P9-02 (#78, ADR-0075: enforcement, grandfathering). Feeds P9-04 (#80, payment adapter), P9-07
  (webhooks), P9-08 (billing portal) and P9-10 (refunds).
- **Owner questions:** ROADMAP decision #66 (all choices below are interim and reversible).

## Context

PRD §3.14 asks for a subscription lifecycle — Trial, Active, Past Due, Cancelled, Expired,
Suspended, Refunded, Grace Period — that "handles renewals, cancellations, failures and
entitlement changes", and warns: "do not assume every provider supports automatic recurring
billing". #79 asks for a UserSubscription model, scheduled transitions in the worker, "only valid
transitions possible; entitlements follow state", exhaustive transition tests and audited state
changes.

The owner has **not chosen a payment provider** and forbids any vendor, checkout, charge, webhook or
new dependency. Iranian gateways generally take one-off payments only, so recurring billing may be
unavailable for most users. There is no admin identity yet (Phase 10).

## Decision

1. **The assignment is the subscription.** A `user_plan_assignments` row (ADR-0074) is the user's
   subscription; no second table. Migration `20261228090000_subscription_lifecycle` widens its
   `status` CHECK to `trial`, `active`, `past_due`, `grace`, `canceled`, `suspended`, `expired`,
   `refunded` (P9-01's `trial` / `canceled` spellings kept), adds `renewal` (`manual` default |
   `auto`) and `grace_ends_at` (CHECK: required, and ≥ `ends_at`, for `past_due` / `grace`).
   **At most one live subscription per user**: the partial unique index (same name) now covers
   `trial`, `active`, `past_due`, `grace`, `suspended` — the P9-01 "one active/trial" invariant is
   kept and widened. A `canceled` row still in force also blocks starting a new one (service).
2. **A pure state machine** (`subscription-lifecycle.ts`): a transition table event → from-state →
   target; anything not in it throws `SubscriptionTransitionError` (`code`
   `INVALID_SUBSCRIPTION_TRANSITION`, a `reason`). `null` = no subscription yet.

   | event            | from → to                                                                      |
   | ---------------- | ------------------------------------------------------------------------------ |
   | `start_trial`    | none → trial (default period 14 days)                                          |
   | `activate`       | none → active; trial → active                                                  |
   | `admin_grant`    | none → active (source `admin`)                                                 |
   | `renew`          | active → active (early renewal); grace → active (manual renewal)               |
   | `payment_failed` | active → past_due (reserved for a provider)                                    |
   | `period_ended`   | active → grace (`renewal` manual) / past_due (`renewal` auto) — the scan       |
   | `recover`        | past_due → active                                                              |
   | `cancel`         | trial, active → canceled (cancel at period end; open-ended → ends now)         |
   | `resume`         | canceled → the state before the cancel (trial / active), only before `ends_at` |
   | `suspend`        | trial, active, past_due, grace, canceled → suspended                           |
   | `reinstate`      | suspended → the state before the suspend                                       |
   | `expire`         | trial, active, past_due, grace, canceled, suspended → expired                  |
   | `refund`         | active, past_due, grace, canceled, suspended, expired → refunded (terminal)    |

   Guards beyond the table: `payment_failed` / `period_ended` need a period end; `renew` /
   `recover` need a new period end after now and after the current one; `resume` only before the
   period ends. `expired` and `refunded` are terminal (only `refund` leaves `expired`).

3. **Entitlements follow the state** (`pickCurrentAssignment`, ADR-0074 §5 extended): `trial` /
   `active` grant until `ends_at`; `canceled` until `ends_at`; `past_due` / `grace` keep the plan
   until `grace_ends_at` (the cutoff) although the period has ended; `suspended`, `expired`,
   `refunded` never grant — the user falls back to the published `free` version. A downgrade keeps
   ADR-0075's grandfathering: only adding is checked, so a user above a free limit keeps and edits
   everything.
4. **Transactions, locks, history.** `SubscriptionLifecycleService.apply` runs one event per
   transaction: a per-user `pg_advisory_xact_lock` serialises every lifecycle change of a user
   (creating events included), the row is locked `FOR UPDATE`, the machine decides, the row is
   updated and **one append-only `subscription_events` row** is written (event, from, to, source
   `system` | `job` | `admin` | `future_provider`, the period end and cutoff after it, when). The
   history is the audit trail #79 asks for (trigger: never updated; rows go only by cascade) plus
   a structured log line (ids and states only). Invalid transitions write nothing.
5. **Idempotency.** An optional `event_key` (1..200 chars, unique per user): a replay returns the
   first result and changes nothing; the same key for a different event is refused
   (`event_key_reused`). Reserved for a future provider's event ids; the scan uses it.
6. **The clock is a job.** `billing.lifecycle-scan` (schedule `billing.lifecycle-scan-hourly`,
   cron `13 * * * *` UTC — a minute no other job uses) applies what is due: trial past `ends_at` →
   `expire`; canceled past `ends_at` → `expire`; active past `ends_at` → `period_ended`; past_due /
   grace past `grace_ends_at` → `expire`. Each with `expectStatus` (re-checked under the lock) and
   the key `scan:<event>:<assignment>:<cutoff>`, so overlapping and repeated runs apply every event
   once (integration-tested). Instants are UTC; the cutoff is `ends_at` + grace days, independent of
   when the scan ran or the user's time zone. A row is never revisited within one run.
7. **Iran / no recurring billing.** `renewal = manual` is the default: at the period end a manual
   subscription enters `grace` (7 days, interim) and is renewed by a new payment (`renew`), not by
   a retry. `auto` and `past_due` exist for a provider that renews by itself; nothing sets them
   today. Owner question #66.
8. **API: minimal.** `GET /account/plan`'s `assignment` gains `renewal` and `graceEndsAt`; `status`
   lists the new states. **No new route**: no purchase, cancel or resume endpoint (#79 does not ask
   for a user cancel toggle; the billing portal is P9-08) and no admin endpoint (Phase 10 RBAC).
   Transitions happen only through the service (internal calls, tests, the scan).
9. **No notifications.** #79 does not require trial-ending or expiry messages; they are a follow-up
   on the notifications of ADR-0070 (#66 item 6).
10. **Privacy.** `subscription_events` has a direct user FK with `ON DELETE CASCADE` (and cascades
    with its assignment) and is exported in the `billing` section (`subscriptionEvents`; the
    internal `event_key` is not exported). `planAssignments` now include `renewal` and
    `graceEndsAt`. No payment data anywhere.

## Alternatives considered

- **A separate `user_subscriptions` table** next to assignments — clean naming, but two rows to
  keep consistent for one fact and a second resolution path; rejected (decision 1). Revisit if a
  subscription ever needs to span several plan versions.
- **Postgres enums / a state column per flag** (`cancel_at_period_end`) — CHECKed text keeps the
  P9-01 style; a separate cancel flag duplicates `canceled`.
- **Resume target stored on the row** — the history already holds it (`from_status` of the last
  cancel / suspend); no extra column.
- **Grace measured from when the scan noticed** — job lag would lengthen grace; rejected for a fixed
  cutoff from the period end.
- **User cancel / resume endpoints now** — not required by #79; belongs to the billing portal
  (P9-08) with CSRF and idempotency.

## Consequences

- P9-04 (payment adapter) drives `activate`, `renew`, `payment_failed`, `recover`, `refund` through
  `SubscriptionLifecycleService` with `source: 'future_provider'` and the provider's event id as
  `event_key`; P9-07 webhooks reuse the same idempotency.
- Changing a plan version mid-subscription (upgrade / downgrade) is not an event yet; it needs the
  owner's proration rules (#64, #66).
- Every subscription has a period or is open-ended (`admin_grant`, lifetime); open-ended ones are
  never touched by the scan.
