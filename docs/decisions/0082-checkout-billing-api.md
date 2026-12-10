# ADR-0082: Checkout and billing portal — server-priced, idempotent, one open checkout per user

- **Status:** Accepted (API part of P9-08; the web billing page follows in a separate PR)
- **Date:** 2026-12-10
- **Backlog:** P9-08 (#84). Builds on P9-01 (ADR-0074 plans and prices), P9-02 (entitlements),
  P9-03/P9-04 (subscription lifecycle), P9-07 (ADR-0078 payments, webhooks, reconciliation),
  P9-05 (ADR-0079 Zarinpal), P9-06 (ADR-0080 Stripe) and P9-09 (ADR-0081 coupons).
- **Owner questions:** ROADMAP decision #72 (all choices below are interim and reversible).

## Context

#84 asks for pricing, checkout and the billing portal. The providers, webhooks, reconciliation,
lifecycle and coupons already exist; what was missing is the user-facing entry point that turns
"buy Pro monthly in IRR with code X" into a provider checkout without trusting the client, and the
read side (history, receipt) plus cancel / resume / portal. No new dependency, migration or job.

## Decision

1. **Endpoints** (all signed in; writes CSRF-protected; OpenAPI tag `Billing`):
   `GET /billing/checkout/options` (configured providers per currency, current subscription,
   whether checkout is allowed and why not), `POST /billing/checkout` (201, rate class
   `expensive`), `GET /billing/payments` (newest 50), `GET /billing/payments/:id` (owner only,
   404 otherwise), `POST /billing/subscription/cancel` (204, class `sensitive`),
   `POST /billing/subscription/resume` (204), `POST /billing/portal` (200, a provider URL).
2. **The client never sends an amount.** The body is `planKey`, `interval`, `currency`, optional
   `couponCode` and a client-generated `checkoutKey` (UUID). The server reads the offered price
   and, with a code, reserves the coupon under the payment's idempotency key (ADR-0081).
3. **Idempotency:** key `checkout:<userId>:<checkoutKey>`. A reused key is `409 CHECKOUT_IN_PROGRESS`;
   so is any other `pending` payment of the user younger than **20 minutes** — one open checkout
   per user, so a double click or a second tab cannot charge twice.
4. **What may be bought** is a pure function, `decideCheckout`: none / trial → `initial` from now;
   `active` → early `renewal` from the current end; `grace` → `renewal` from now; `past_due` →
   `recovery`. Refused (`409 CHECKOUT_NOT_ALLOWED` with a reason): a provider-managed
   subscription (use the portal), an open-ended (lifetime/admin) plan, `canceled` (resume
   instead), `suspended`, a different plan or interval change to lifetime (plan changes wait for an
   owner decision), and a renewal in a different currency than the last paid one. Calendar
   intervals are added in UTC and clamp month ends (31 Jan + 1 month = 28/29 Feb).
5. **Provider call:** an auto-renewing provider (Stripe) gets `createSubscription` only for USD
   month / year without a coupon; everything else is a one-off `createCheckout` (manual renewal,
   Zarinpal). A provider fault releases the coupon and returns `502 PAYMENT_PROVIDER_ERROR`;
   a currency with no configured provider is `503 PAYMENT_UNAVAILABLE`; an unknown or hidden price
   is `422 PRICE_NOT_OFFERED`.
6. **Recording:** the `payments` row (`pending`, its key, purpose, the paid-through date it buys)
   and the coupon link are written in one transaction after the provider answered. **The outcome
   is never taken from the browser** — the return callback, the signed webhook and the hourly
   reconciliation settle it (ADR-0078/0079/0080).
7. **Return URL:** the provider returns to `${API_PUBLIC_URL}/api/v1/billing/callback/<provider>`,
   which now 303s to `${WEB_APP_URL}/settings/billing?payment=succeeded|pending|failed`.
   `API_PUBLIC_URL` is validated in the env schema.
8. **Cancel / resume:** a provider subscription cancels at period end through the provider;
   manual renewal cancels / resumes through the lifecycle (`canceled` keeps access until the end).
   Resume of a provider subscription is done in the portal.
9. **Five new error codes** (fa/en messages): `CHECKOUT_NOT_ALLOWED`, `CHECKOUT_IN_PROGRESS`,
   `PRICE_NOT_OFFERED`, `PAYMENT_UNAVAILABLE`, `PAYMENT_PROVIDER_ERROR`.

## Consequences

- With `PAYMENTS_PROVIDER=none` (production today) checkout answers 503 and nothing changes
  for users. Activating a provider remains an owner action (ADR-0079/0080 checklists).
- Still to build for #84: the web billing page (`/settings/billing`: plans, checkout, history,
  receipt, cancel / resume / portal, en/fa) and its Playwright journeys 12–14; the public pricing
  page needs `GET /plans` to become public (decision #64 item 10).

## Tests

Unit `checkout-policy.test.ts` (intervals, every purpose and refusal); shared-validation
`billing.test.ts` (strict body, no amount); OpenAPI contract updated; integration
`checkout.int.test.ts` (IRR Zarinpal journey to Pro with history and receipt, USD Stripe
subscription, renewal, open-checkout guard, provider fault releasing the coupon, coupon redeem,
price not offered, cancel / resume, portal) with providers mocked — no network.
