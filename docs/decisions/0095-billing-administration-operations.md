# ADR-0095: Billing administration part 2 — operations views, coupon admin over HTTP, plan draft versions

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

Backlog P10-08 (#94) asks for admin views of failed payments, webhooks and reconciliation,
versioned plan edits, coupon management and refunds. Part 1 (ADR-0092, decision #82) built
read-only plans / subscriptions / payments, gateway on/off switches and an audited manual plan
grant / revoke. The owner's binding rules still hold: no provider secret ever enters the admin, no
payment activation in production from the admin, no real provider call in tests, published prices
are immutable (a change is a new plan version), every money-affecting write needs a dedicated
permission (decision #76 matrix, deny by default), a fresh step-up, a reason, a request key and an
audit record with before / after in the same transaction. P10-07 (ADR-0094) started auditing
reads of customer records; billing record lists are customer records too.

The building blocks exist: the coupon functions behind the `coupons` CLI (P9-09, ADR-0081: coupon
audit rows, immutable terms by trigger, one-way deactivation), `PlanCatalogService` draft /
publish (P9-01, ADR-0074: published / retired versions and their prices immutable by trigger, at
most one published version per plan), the reconciliation fields on `payments` and
`payment_webhook_events` (P9-07, ADR-0078). Refunds do **not** exist in the provider layer for any
real gateway: the Stripe adapter declares no refund capability (refunds were deferred to P9-10,
which is not built) and Zarinpal has none; only the in-memory fake refunds.

## Decision

1. **Operations views** (`payments.read`, read-only, under `/api/v1/admin/billing/operations/*`;
   not in OpenAPI, ADR-0005):
   - `GET reconciliation` — counts computed from the database at read time: pending payments, those
     due for a re-check, **unreconciled** ones (still pending, checks exhausted — they need a
     person), the oldest pending, failures in the last 7 days; webhook events stuck in `received`
     past the stuck threshold, `failed` (will retry) and `dead`; the job's schedule and limits
     (`RECONCILE_POLICY`). No new table, no job-run log.
   - `GET webhooks?status=problems|received|failed|dead|processed|ignored&provider=` — newest
     first, keyset cursor, 1–100. Columns are a fixed select: id, provider, the provider's event id
     and reference, kind, purpose, status, error code, attempts, next attempt, amount / currency,
     user id, payment id, times. **Never** `payload_sha256`, `payment_key` (our idempotency key the
     provider echoes back), `customer_ref`, `subscription_ref` or `related_refs`. We never stored a
     payload.
   - `GET payments?state=failed|unreconciled|pending&provider=` — the part 1 payment view plus
     `checkAttempts` / `nextCheckAt`; never the idempotency key.
   - No reconciliation trigger and no webhook replay from the admin in part 2 (both are writes
     against provider state; the hourly job already retries).
2. **Reads are audited** like P10-07: `admin.billing.records_viewed` (view, filters, result count,
   first / next page, the account when a list is filtered to one user) is written before the
   answer leaves; a failed write fails the read. This now also covers part 1's `GET payments` and
   `GET subscriptions`. Plans, gateways and coupons are not customer records and stay unaudited.
3. **Coupons over HTTP**: `GET coupons` (`coupons.read`), `POST coupons` and
   `POST coupons/:couponId/deactivate` (`coupons.write`). **`coupons.write` now requires a fresh
   step-up** (catalogue change, RBAC unit test): a coupon changes what customers pay. The create body
   is the CLI's terms (validated again by `couponCreateSchema`: percent 1–99 or a fixed amount per
   currency, IRR in whole Toman, plans, intervals, inclusive UTC days, limits) plus `reason` and
   `requestKey`; `created_by` is `admin:<adminId>`. There is **no edit route**; terms stay immutable
   by the existing trigger, so "no edits to amounts on redeemed coupons" holds for every coupon.
   Deactivation is one-way, idempotent by state (`changed: false`, nothing written). The coupon
   audit row (`coupon_audit_events`) and the admin audit record (`admin.billing.coupon_created` /
   `coupon_deactivated`, before / after, reason, `attemptId`) are written in one transaction.
   Refusals: 409 `ADMIN_COUPON_REFUSED` (`details.reason`: `invalid_input`, `code_taken`,
   `request_key_reused`), 404 unknown coupon.
4. **Plan draft versions** (`plans.write`, step-up):
   - `POST plans/:planKey/drafts { notes?, entitlements?, prices?, reason, requestKey }` — a new
     draft version (next number) copied from the published version (or the newest when none is
     published); `entitlements` overrides single values (registry keys only, value of the right
     kind), `prices` — when given — replaces the whole list. Prices are integer minor units; IRR in
     whole Toman; a price **on sale** must reach the provider minimum (10,000 rials / 50 cents); the
     free plan has no prices; one draft per plan at a time.
   - `POST plans/versions/:versionId/discard { reason, requestKey }` — deletes a draft (cascade;
     allowed only for drafts by the triggers).
   - `POST plans/versions/:versionId/publish { reason, requestKey }` —
     `PlanCatalogService.publishVersionIn` retires the published version and publishes the draft in
     the same transaction as the audit record; existing subscribers keep their version; prices of published and retired
     versions never change (existing trigger, integration-tested).
   - Audit: `admin.billing.plan_draft_created` / `plan_draft_discarded` / `plan_version_published`
     (target `plan` by id; details plan, version, base version, a flat price summary such as
     `USD/month 599 on`, the entitlement changes; publish before / after = published version and its
     prices). Refusals: 409 `ADMIN_PLAN_EDIT_REFUSED` (`details.reason`: `draft_exists`,
     `not_draft`, `free_plan_priced`, `duplicate_price`, `price_not_whole_toman`,
     `price_below_provider_minimum`, `invalid_entitlement_value`), 404 unknown plan / version;
     refusals audited `refused` (best effort).
   - Publishing never activates a payment provider: whether a price can be paid still depends on
     the environment's gateway configuration and production approval flags (env only) and the
     admin gateway switch.
5. **Idempotency.** Every write carries the admin's UUID `requestKey`, stored as `attemptId` in the
   success audit record. Each area serialises its writes with a transaction-scoped advisory lock
   (`habit:admin-coupons`, `habit:admin-plan-catalog`) and looks for that record first, so a retry —
   also five concurrent ones — answers `200 { changed: false, item }` with no second change and no
   second record; a key reused for another coupon code is refused. State repeats (deactivating an
   inactive coupon, a published version's publish retried) answer `changed: false` too. No new
   table: the append-only audit log is the ledger.
6. **Refunds are not built (part 3).** The provider abstraction has `refund()`, but no real
   gateway implements it (Stripe adapter: capability not declared; Zarinpal: unsupported). An admin
   refund route that only the fake could serve would be untestable against reality and would invite
   a later "flip" without the provider work. Part 3 = P9-10 first (Stripe refund in the adapter,
   `charge.refunded` partial handling, coupon place on refund — decision #71 (6)), then the admin
   route: `payments.refund`, step-up, reason, request key as the provider idempotency key,
   amount ≤ captured − refunded in integer minor units, audited. Owner question #85 (1).
7. **Console.** The Billing page gains: a draft panel per plan (`plans.write`: edit prices in minor
   units with an on-sale switch, notes, reason; publish / discard behind a confirmation; a warning
   on the free plan), a Coupons section (`coupons.read`; create / deactivate with `coupons.write`)
   and Payment operations (`payments.read`: reconciliation counts, problem webhooks and payments
   with filters). Entitlement editing is API-only for now. fa / en with identical keys, logical CSS,
   step-up and a fresh request key per attempt.

## Consequences

- Billing Admin can run day-to-day billing (coupons, prices through versions, failure triage)
  within its permissions; Support and the analyst cannot (integration-tested per role).
- Operators no longer need database access for coupons; the CLI keeps working (same functions).
- A step-up is now needed for coupon writes (they were not reachable over HTTP before, so no
  existing flow changes).
- The audit log grows with each billing list read (small rows).
- New error codes `ADMIN_PLAN_EDIT_REFUSED`, `ADMIN_COUPON_REFUSED` (web and admin messages). No new
  dependency, no migration.
- Still open for #94: refunds (part 3), admin e2e journeys (Playwright) — so #94 stays open.

## Alternatives considered

- **Edit a draft in place (PATCH)** — more flexible, but more states to audit; a draft is cheap
  to discard and recreate. Rejected for part 2.
- **An idempotency table for admin writes** — the append-only audit log already records every
  success with its `attemptId`; a second ledger would need its own retention. Rejected.
- **Edit coupon terms while unredeemed** — terms are immutable by trigger (ADR-0081) so a code
  shared with customers never silently changes; a new coupon is the change. Kept.
- **Admin refunds through the fake only** — see 6. Rejected until a real gateway refunds.
- **Reconciliation "run now" button** — a write that calls providers; the hourly job covers it and
  `system.jobs.write` can retry a failed run (ADR-0093). Deferred.
