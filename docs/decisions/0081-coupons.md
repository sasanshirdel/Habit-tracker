# ADR-0081: Coupons — limits that hold under concurrency, deterministic pricing and an audit log

- **Status:** Accepted
- **Date:** 2026-12-05
- **Backlog:** P9-09 (#85). Builds on P9-01 (#77, ADR-0074: plans and prices in integer minor
  units), P9-07 (#83, ADR-0078: `payments`, webhooks, reconciliation), P9-05 (#81, ADR-0079:
  Zarinpal) and P9-06 (#82, ADR-0080: Stripe). Feeds P9-08 (#84, checkout and billing UI).
- **Owner questions:** ROADMAP decision #71 (all choices below are interim and reversible).

## Context

#85 asks for "configurable coupons with limits and audit" (scope Coupon, CouponRedemption):
"coupons apply correctly and cannot be over-redeemed", tested with **concurrency tests**, and
**rate-limited redemption attempts**. The checkout UI (#84) does not exist yet, so this item
provides the server-side pricing function the checkout will call: given a plan price, a currency
and a code, return the discounted amount, and reserve / redeem the coupon atomically with the
payment's idempotency key.

There is no admin role in the repository (the admin RBAC is Phase 10; plans are changed only by
reviewed code, ADR-0074 §11). No new dependency, no real payment call.

## Decision

1. **Tables** (migration `20270105090000_coupons`; text columns with CHECKs, no Postgres enums):
   - `coupons` — system data (no `user_id`, not exported). `code` is stored **normalised**
     (`normalizeCouponCode`: NFKC, Persian / Arabic-Indic digits → ASCII, spaces, hyphens and
     underscores removed, upper case; 4–32 `[A-Z0-9]`), so the plain unique index makes codes
     unique case-insensitively. `kind` `percent` (`percent_off` 1–100) or `fixed` (`amount_off_irr`
     in rials, a multiple of 10, and / or `amount_off_usd` in cents — a fixed coupon applies only to
     the currencies it has an amount for). Restrictions: `plan_keys` and `intervals` (empty = any),
     `valid_from` / `valid_until` (**inclusive UTC calendar days**, `DATE`), `max_redemptions`
     (null = unlimited), `per_user_limit` (default 1, ≤ 100), `first_time_only` (the user has never
     had a successful payment), `active`, `description`, `created_by` (the operator, free text — not
     a user FK), `deactivated_at`. `claimed_count` is the number of places held (reserved +
     redeemed). **Terms are immutable and coupons are never deleted** (trigger); the only change is a
     one-way deactivation.
   - `coupon_redemptions` — one row per checkout that uses a coupon: coupon FK (restrict), user FK
     (**cascade**), payment FK (nullable, set null), `idempotency_key` (**unique** — the payment's
     key, so one coupon per payment), `status` `reserved` → `redeemed` | `released` (forward only,
     trigger), `user_slot`, a snapshot of `plan_key`, `interval`, `currency`, `price_minor`,
     `discount_minor`, `amount_minor` (CHECK `amount = price − discount`, `0 ≤ discount ≤ price`),
     `expires_at`, `redeemed_at`, `released_at`, `release_reason` (`payment_failed` | `expired` |
     `canceled`). **Exported** (`billing.couponRedemptions`, with the coupon's code; never the
     idempotency key).
   - `coupon_audit_events` — append-only (trigger) log of admin actions (`created`, `deactivated`)
     with the operator and a JSON detail. System data, not exported.

2. **Over-redemption is impossible at the database level**, whatever the caller:
   - a `BEFORE INSERT` trigger on `coupon_redemptions` increments `coupons.claimed_count`, whose
     CHECK `claimed_count <= max_redemptions` refuses one place too many (the increment takes the
     coupon row lock, so concurrent inserts serialise on it); a release decrements it, and deleting a
     still-reserved row (account purge) gives its place back. A **redeemed** row deleted with its
     account keeps its place — the coupon was used, and deleting accounts must not refill a limited
     campaign;
   - a **partial unique index** `(coupon_id, user_id, user_slot) WHERE status <> 'released'` plus a
     trigger check `user_slot <= per_user_limit`: a user can hold at most `per_user_limit` places;
   - `idempotency_key` unique: one reservation per payment, no stacking;
   - the trigger refuses any other status move and any change of the coupon, user, key, slot or
     amounts of a redemption.

   The service additionally **locks the coupon row** (`SELECT … FOR UPDATE`) before checking the
   rules, so concurrent requests are refused cleanly (422) instead of by a constraint error, and the
   lowest free user slot is chosen under that lock.

3. **Pricing** (`coupon-pricing.ts`, pure, BigInt): percentage discount `floor(price × p / 100)`,
   fixed discount the coupon's amount for the currency; never more than the price; **rounded down**
   to `COUPON_ROUNDING_UNIT` (10 rials = one Toman for IRR, so whole-Toman prices stay whole; one
   cent for USD). The quote, the reservation and the amount sent to the provider are the same
   number. A coupon that takes nothing off (e.g. a price already at the minimum) is refused.

4. **Never below zero, never below the provider minimum.** `PROVIDER_MINIMUM_MINOR`: IRR
   **10,000 rials** (Zarinpal's documented minimum for `amount`), USD **50 cents** (Stripe's USD
   minimum). A discounted amount below it — including zero — is raised to `min(price, minimum)` and
   the quote says `minimumApplied: true`. Consequently **no coupon grants a plan without a
   payment**: the admin path refuses `percentOff = 100` (the database allows 100 so the owner's
   decision needs no migration), and a fixed coupon larger than the price charges the minimum. A
   zero-amount "free grant" path (no provider, an `admin`-source assignment) is an owner question
   (#71 items 4 and 5).

5. **Reserve → redeem / release, keyed by the payment's idempotency key** (`coupon.service.ts`,
   exported from the billing module for #84):
   - `CouponService.quote(userId, code, { planKey, interval, currency })` — the offered price
     (published version of an active plan, price `active` and not a placeholder) with the coupon;
     nothing reserved.
   - `reserveCouponIn(tx, { userId, code, planKey, interval, currency, idempotencyKey })` — inside
     the checkout's transaction: lock the coupon, re-check every rule, insert a `reserved`
     redemption expiring in **30 minutes** unless a payment is linked. Replaying the same key
     returns the same reservation (also concurrently); the same key with another coupon, user or
     price is 409 `IDEMPOTENCY_KEY_REUSED`; a released key cannot be revived.
   - `attachCouponPaymentIn(tx, { idempotencyKey, paymentId, userId })` — #84 calls it in the
     transaction that writes the `payments` row (whose `idempotency_key` is the same key).
   - `settleCouponForPaymentIn(tx, paymentId, status)` — called **where payments settle**: the
     webhook processing (`PaymentWebhookService`, after the forward-only status update) and
     `applySettlementIn` (reconciliation and provider return callback). Success (`succeeded`,
     `partially_refunded`, `refunded`) → `redeemed`; `declined` / `canceled` → `released` (place
     back). Found by `payment_id`, or by the payment's idempotency key when the checkout did not
     link it. A later refund leaves it redeemed (#71 item 6).
   - `releaseCouponReservationIn(tx, key)` — the checkout gave up before paying.
   - **Expiry, no new cron:** the hourly `billing.payments-reconcile` job (minute 33, ADR-0078)
     first releases reservations with no payment row after their 30 minutes, and any still reserved
     behind a declined / canceled payment (safety net). It runs even with `PAYMENTS_PROVIDER=none`
     (one `UPDATE` pair) and adds `couponsReleased` to the report. Job count stays **14**. A
     reservation whose payment is still `pending` is kept until the payment settles. If a payment
     succeeds after its unlinked reservation expired, the payment is honoured, the coupon place is
     not taken back (no over-redemption) and a warning is logged.

6. **Administration: a CLI with an audit log, no HTTP admin route.** No admin role exists, so
   coupons are created, listed and deactivated by operators with
   `pnpm --filter @habit/api coupons -- create|list|deactivate …` (after `pnpm build`; reads
   `DATABASE_URL`, never prints it). `--actor` is required for every write and recorded in
   `coupon_audit_events` in the same transaction (`createCoupon`, `deactivateCoupon`); `listCoupons`
   shows held and redeemed counts. An admin HTTP surface waits for the Phase 10 RBAC. Deactivating a
   coupon stops new quotes and reservations; reservations already made still redeem when their
   payment succeeds.

7. **API:** `POST /api/v1/billing/coupons/validate` — signed in (global `AuthGuard`), CSRF token
   required (like every unsafe signed-in route; no allow-list change), strict body (`code` as typed
   ≤ 64 chars, `planKey`, `interval`, `currency`), new rate-limit class **`coupon`: 10 requests per
   15 minutes per user, fails closed** (right or wrong codes alike; #84's checkout must use the same
   class when a code is present). **Uniform errors:** every unusable coupon — unknown, malformed,
   inactive, outside its dates, used up, per-user limit reached, first payments only, other plan /
   interval / currency, price not on sale — is the same 422 **`COUPON_INVALID`** ("This coupon
   cannot be used.", no details), so the answer never reveals whether a code exists. New error code
   (`API_ERROR_CODES`, fa/en messages). OpenAPI: path `/billing/coupons/validate`, components
   `CouponQuote`, `CouponInvalidError`, tag `Coupons`.

8. **Renewals:** a coupon applies to the payment it is reserved for — in practice the **first**
   payment; renewals are charged the full price (#71 item 3). Stripe subscription-mode checkout
   bills a configured Stripe Price, so a discounted first period there needs a Stripe coupon or a
   one-time first payment — decided with #84.

## Consequences

- Covered by unit tests (`coupons.test.ts`: rounding per currency, minimums, large IRR values,
  determinism, applicability, inclusive UTC days, admin input, CLI parsing; `billing.test.ts` in
  shared-validation: normalisation incl. Persian digits) and `coupons.int.test.ts`: validate route
  (auth, CSRF, strict body, uniform 422 for twelve refusal reasons, rate limit 429), **N parallel
  reservations against max M** (24 vs 5), one user's parallel reservations against the per-user
  limit, mixed contention, idempotent replay incl. concurrent, the database refusing over-redemption
  and illegal changes without the service, redemption by webhook and by the reconciliation, release
  on decline, expiry after 30 minutes, export, cascade, audited admin functions.
- #84 must: quote, then `reserveCouponIn` + provider checkout with exactly `amountMinor` + insert
  the payment with the same idempotency key + `attachCouponPaymentIn` in that transaction, and
  `releaseCouponReservationIn` if it aborts.
- Pricing never produces a sub-minimum or zero charge until the owner decides otherwise.

## Alternatives considered

- **Counting redemptions with `SELECT count(*)` under `SERIALIZABLE`**: correct but retries on
  serialisation failures and no constraint to fall back on. Rejected for the counter + CHECK.
- **One slot row per available place (pre-allocated)**: makes `max_redemptions` a unique index but
  creates up to a million rows per coupon. Rejected; the counter CHECK does the same with one row.
- **Advisory locks only**: protect only callers that take them. Rejected as the sole guard.
- **Distinct errors per reason (expired, used up…)**: friendlier, but confirms that a guessed code
  exists. Rejected; the UI shows one message.
- **Admin HTTP routes guarded by an env allow-list of user ids**: an ad-hoc role system before
  Phase 10. Rejected for the CLI.
- **A separate expiry cron**: one more schedule for one `UPDATE`; folded into the reconciliation.
