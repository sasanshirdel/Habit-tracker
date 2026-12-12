# ADR-0092: Billing administration — read views, gateway on/off switches, audited manual plan grant / revoke

- **Status:** Accepted
- **Date:** 2026-12-13

## Context

PRD §4 (admin: plans, subscriptions, payments) and backlog P10-08 (#94) ask for admin views of
plans / prices / entitlements, subscriptions, payments and payment providers, versioned plan edits,
manual adjustments with audit, refunds, failed payments, webhooks and reconciliation. The
permissions exist (ADR-0086: `plans.read|write`, `subscriptions.read|adjust`, `payments.read|refund`,
`payments.providers.write` — the last held by Owner and Super Admin only, ROADMAP decision #76; the
writes need a fresh step-up). The owner set binding rules for this item: gateways are managed
**on/off only** from the admin; provider secrets / API keys are **never** entered, stored or shown
in the admin (only "configured: yes/no"); every money-affecting or gateway write needs step-up and
is audited with before / after; no payment activation in production; prices are immutable (a new
price is a new version). The item is too large for one change; this ADR covers **part 1**.

## Decision

1. **Admin API** `/api/v1/admin/billing/*` (admin module, `AdminBillingController` /
   `AdminBillingService`; not in OpenAPI, ADR-0005). Every route declares one catalogue permission
   (deny by default, start-up check, route-guards pinning):
   - `GET plans` (`plans.read`) — plans, versions (newest first), entitlements, prices (integer minor
     units + currency), live subscriptions per version. **Read-only**: there is no plan or price write
     route; prices of a published version stay immutable (existing trigger). Versioned plan editing
     is part 2.
   - `GET subscriptions` (`subscriptions.read`), `GET payments` (`payments.read`) — newest first by
     id (UUIDv7), filters (`status`, `userId`, `provider`), `cursor` / `limit` ≤ 100. Payments never
     include the idempotency key; user ids only, no e-mail.
   - `GET gateways` (`payments.read`) and `PUT gateways/:provider { enabled }`
     (`payments.providers.write`, step-up) — see 2.
   - `GET users/lookup?userId=|email=` (`subscriptions.read`) — **exact** id or e-mail
     (case-insensitive as stored), no partial / fuzzy search (P10-07's directory is not built); a
     deleted account is 404. Returns the current subscription, whether a provider subscription is
     live, the last 20 subscriptions, lifecycle events and payments — never the e-mail.
   - `POST users/:userId/plan/grant { planKey, days, reason, requestKey }` and
     `POST users/:userId/plan/revoke { reason, requestKey }` (`subscriptions.adjust`, step-up) — see 3.
2. **Gateway switches** — additive migration `20270115090000_payment_gateway_switches`:
   `payment_gateway_switches` (provider → enabled, CHECK on the id; no row = on, so applying it
   changes nothing). A switch only **narrows** the environment: a gateway is _open_ when the
   environment configures it (`gateway.enabled`) **and** no admin switched it off. Checkout
   (`GET /billing/checkout/options`, `POST /billing/checkout`) consults the switch; an off gateway
   answers 503 `PAYMENT_UNAVAILABLE`. Return callbacks, signed webhooks and the reconciliation do
   **not** consult it, so payments already started still settle; history, cancel / resume and the
   portal keep working. Switching on never configures or activates a provider (production approval
   flags stay env-only). The admin view reads only non-secret config (routes per currency, the mode
   label `sandbox` / `test` / `production` / `live`) and says `configured: true|false`; the fake is
   listed only where configured (development / test). No credential field exists in the API, the
   table or the UI; a body with an extra key is 400.
3. **Manual plan grant / revoke** through the existing lifecycle (ADR-0076): grant =
   `admin_grant` (none → `active`, source `admin`) of a non-free plan's published version for
   `days` 1–366 from the server clock (UTC); open-ended grants are not offered. Revoke = `expire` of
   the current subscription, **only when an admin granted it** (`source = admin`) and no provider
   subscription is live — a paid plan's withdrawal is a refund question (part 2). The admin's
   `requestKey` (UUID) becomes the lifecycle `event_key` `admin:<requestKey>`: a retried request is
   a replay that changes nothing and writes no second audit record. Change and audit record are one
   transaction. Refusals: 409 `ADMIN_PLAN_CHANGE_REFUSED` with `details.reason`
   (`already_subscribed`, `no_subscription`, `not_admin_granted`, `provider_subscription_live`,
   `changed_concurrently`, `event_key_reused`), 422 `PLAN_NOT_GRANTABLE`, 404 unknown / deleted
   account — each refusal audited `refused` (best effort). Entitlements follow automatically (they
   are resolved from the assignment on every request).
4. **Audit** (single writer `AdminAuditService`): new actions `admin.billing.gateway_changed`
   (target `payment_gateway`, before / after `{ enabled, stored }`), `admin.billing.plan_granted`,
   `admin.billing.plan_revoked` (target `user` by id; details `reason`, `plan`, `days`, `attemptId`,
   `actorRole`; before / after `{ assignmentId, plan, planVersion, status, source, endsAt }`). Keys
   avoid the redaction guard's secret words, so nothing useful is redacted and nothing secret is
   stored. Reads are not audited (as for the audit viewer, decision #77; owner question #82).
5. **Admin console** page `/billing` (nav visible with any of `plans.read`, `subscriptions.read`,
   `payments.read`): gateways with on/off (enabled only with `payments.providers.write`), plans and
   prices with the immutability notice, one-account lookup with grant (plan, days, reason) and
   revoke (reason + confirmation), recent subscriptions and payments with status filters and "load
   more". Writes go through `useStepUp`; each attempt carries a fresh `requestKey`. fa / en messages
   with identical keys; logical CSS only.

## Consequences

- Billing / Support / Analyst roles act only within their permissions (integration-tested per
  role); Billing Admin cannot touch gateways.
- Turning a gateway off is a safe, reversible kill switch for new charges that never strands an
  in-flight payment.
- New error codes `ADMIN_PLAN_CHANGE_REFUSED`, `PLAN_NOT_GRANTABLE` (web and admin messages).
- No new dependency; one additive table.

## Not in part 1 (part 2+)

Versioned plan / price editing (create a draft version, publish), refunds (`payments.refund`:
audited, step-up, idempotent, through the provider abstraction where supported — Zarinpal has none),
failed-payment and webhook / dead-letter views, reconciliation trigger, coupon admin over HTTP,
admin e2e journeys (Playwright).

## Alternatives considered

- **Store provider credentials in the database, edited from the admin** — rejected by the owner
  (secrets stay in the secret store / environment).
- **Reuse the `payments` module switch** (ADR-0091) for gateways — too coarse: it cannot close one
  channel (IRR vs USD) and it is a product switch, not a billing one; both now apply.
- **Allow revoking any subscription** — rejected for part 1: withdrawing a paid plan without a
  refund decision affects money.
