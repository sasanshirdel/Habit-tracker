# ADR-0078: Payment webhook verification, idempotency and reconciliation (provider-agnostic)

- **Status:** Accepted
- **Date:** 2026-12-05
- **Backlog:** P9-07 (#83). Builds on P9-03 (#79, ADR-0076: lifecycle events with `event_key`) and
  P9-04 (#80, ADR-0077: adapter interface, capabilities, registry, fake). Its listed
  dependencies P9-05 (#81) and P9-06 (#82) are **not built**: the owner chose the providers on
  2026-12-05 (Zarinpal for Iran, Stripe for international) but asked to keep this item
  provider-agnostic and exercised by the fake only; the adapters come next.
- **Owner questions:** ROADMAP decision #68 (all choices below are interim and reversible).

## Context

#83 asks for "signature verification, dedup, ordered processing and periodic reconciliation
against provider records", with "duplicate/forged webhooks have no effect" and "mismatches
reported", tested with replayed and tampered payloads. PRD payment security: verify server-side,
never trust success redirects, verify webhook signatures, idempotency, protect credentials, audit
payment changes.

Constraints from the owner for this item: no real provider, no vendor SDK or HTTP calls, no new
dependency, no checkout and no charging; with `PAYMENTS_PROVIDER=none` (the production default)
the webhook endpoint must do nothing. Owner decision of 2026-12-05: **Zarinpal** (Iran) and
**Stripe** (international) — design so both fit next.

The two chosen providers confirm in opposite ways:

- **Stripe** sends signed webhooks: header `Stripe-Signature: t=<unix>,v1=<hex>[,v1=…]`, where
  each `v1` is `hex(HMAC-SHA256(endpoint_secret, "<t>.<raw body>"))`; several `v1` values appear
  while a secret rotates; the default tolerance is 300 s.
- **Zarinpal** has **no signed webhooks**. Its flow is redirect plus server-side verify:
  `PaymentRequest` (server → Zarinpal, returns an `Authority`) → `StartPay/<Authority>` (browser)
  → callback to our return URL with `Authority` and `Status` query parameters (untrusted) →
  `PaymentVerification` (server → Zarinpal, with the amount) decides. A payer who never comes
  back leaves the payment pending until we verify it ourselves.

## Decision

1. **Endpoint** `POST /api/v1/billing/webhooks/:provider` (`PaymentWebhooksController`).
   - `@Public()` — no session is looked up, so the session-bound CSRF token does not apply; the
     provider's signature over the raw body is the credential. Listed in the route-guards
     allow-list. The origin layer of the `AuthGuard` still runs: a browser `Origin` or
     `Sec-Fetch-Site` from anywhere else is refused (providers send neither).
   - **Raw body**: `configureApp` mounts `rawBodyMiddleware` on `/api/v1/billing/webhooks` before
     the JSON parser (Nest's built-in parser is off, ADR-0010 conventions); it keeps the exact
     UTF-8 text (never re-serialised JSON) and marks the request parsed so the JSON parser skips
     it. Limit **64 KiB** (413 `PAYLOAD_TOO_LARGE`).
   - Only `content-type`, `*-signature` and `*-timestamp` headers reach the adapter; cookies never.
   - Rate limit: the global `default` class (per address). Not `auth` (10 / 5 min) — a provider
     retries in bursts and the signature, not throttling, is the defence.
   - **404 `NOT_FOUND`** unless the provider id is configured (default or a currency route),
     enabled and declares `webhooks`. So `none` (production today) answers 404 for every id
     without reading the body, and Zarinpal will answer 404 too. 404 rather than 503: the route
     does not exist for that provider; 503 would invite retries.
   - Bad or missing signature, or a timestamp outside the window → **401 `UNAUTHENTICATED`**
     ("Webhook rejected."); a signed body that is not a known event → **400 `BAD_REQUEST`**. Fixed
     messages, nothing echoed, nothing written. No new error codes.
   - Once verified and stored the answer is **200 `{ received: true }`** — processed, ignored,
     failed (retried by us) or duplicate — so the provider stops resending.
   - `@ApiExclude()`: provider-to-server, not part of the client API, so the OpenAPI path and
     component lists are unchanged (the convention allows exclusion; ADR-0012).

2. **Signatures** (`@habit/payments` `webhook-signature.ts`, `node:crypto` only). The adapter
   contract gains `verifyWebhook(request): WebhookVerification` (`{ ok, timestamp }` or a reason
   code: `unsupported`, `missing_header`, `malformed_header`, `no_signature`,
   `timestamp_out_of_tolerance`, `signature_mismatch`); `parseWebhook` must call it first. The
   generic helper implements **exactly the Stripe-Signature scheme**: `signWebhookPayload` /
   `verifyWebhookSignature` over `"<t>.<raw body>"`, several `v1` values accepted, unknown schemes
   (`v0`) ignored, several of our secrets accepted (rotation), **300 s** default tolerance applied
   in both directions (past and future), constant-time `timingSafeEqual` on equal-length digests,
   bounded header parsing (≤ 1 KiB). The Stripe adapter (P9-06) can call it with header
   `stripe-signature` and its endpoint secret unchanged. The **fake** now signs the same way
   (header `fake-signature`) with `PAYMENTS_FAKE_WEBHOOK_SECRET`, which is **required, ≥ 32
   characters, whenever `fake` is configured** (startup fails otherwise, naming the setting only)
   and kept non-enumerable on the config. Unit tests building the fake directly use a public
   test-only default. `none` answers `unsupported`. The fake adapter class stays internal (only
   `FAKE_SIGNATURE_HEADER` is exported).

3. **Tables** (migration `20261230090000_payment_webhooks`). We **add a minimal `payments` table
   now** (resolving ROADMAP #67 item 5): a webhook carries only the provider reference, so
   mapping it to a user needs our own record, and Zarinpal-style redirect payments must be
   re-verified from a list of what is pending.
   - `payments`: user FK **cascade**, `provider`, `provider_ref` (unique per provider), `purpose`,
     `plan_key`, `amount_minor` BIGINT (IRR exceeds int32), `currency`, `status` (the six
     `PAYMENT_STATUSES`), `refunded_minor`, `idempotency_key` (unique, not exported),
     `period_ends_at` (the paid-through date the lifecycle gets), `failure_code`,
     `check_attempts`, `next_check_at`, `settled_at`, timestamps. CHECKs on every enum, amount and
     length. **Exported** in the `billing` section (`payments`). Nothing writes it in production
     yet: checkout (P9-08) will.
   - `payment_webhook_events`: `(provider, provider_event_id)` **unique** — the dedupe key;
     `user_id` **nullable** (an event may never map to a user, e.g. an unknown reference) with
     FK cascade; `payment_id` FK cascade; normalised `provider_ref`, `kind`, `purpose`, amount;
     `payload_sha256` of the raw body — **never the body**; `status` `received` | `processed` |
     `ignored` | `failed` | `dead`, `error_code`, `attempts`, `next_attempt_at`, `occurred_at`,
     `received_at`, `processed_at`. **Not exported** (processing metadata; the outcome is
     exported as `payments` and `subscriptionEvents`). **Retention 90 days** after a terminal
     state, purged by the reconciliation job (no separate purge job).

4. **Idempotency and processing** (`PaymentWebhookService`). `INSERT … ON CONFLICT (provider,
provider_event_id) DO NOTHING RETURNING id`: a duplicate (same id, any body, concurrent or
   later) returns 200 and is never processed again. Processing runs in **one transaction**: lock
   the event row, lock the payment `FOR UPDATE` by `(provider, provider_ref)`, reject an amount or
   currency mismatch (dead-lettered at once — never treated as paid), move the payment status
   **forward only** (pending → declined/canceled → succeeded → partially_refunded → refunded; a
   late `pending` or a repeated success is `ignored` / `stale_status`), and apply the lifecycle
   event from `lifecycleInputForPayment` through `SubscriptionLifecycleService.applyIn` in the
   same transaction (event key `pay:<provider>:<ref>:<kind>`, ADR-0076), with the payment's
   `plan_key` and `period_ends_at`. **Ordering**: a transition the lifecycle refuses (a refund
   before the activation) rolls back everything and marks the event `failed`
   (`lifecycle_<reason>`) with a retry time; an unknown reference is `failed`
   (`unknown_reference`, the checkout row may not be committed yet). Payment-row locks plus
   forward-only statuses also keep a webhook and the reconciliation from both activating.

5. **Reconciliation** — job `billing.payments-reconcile`, schedule
   `billing.payments-reconcile-hourly`, **`33 * * * *` UTC** (a minute no other job uses; after
   the lifecycle scan at :13). Worker job count 13 → **14**. Per enabled provider:
   - **webhook retries**: `failed` events whose `next_attempt_at` is due and `received` events
     stuck > 5 min are processed again; backoff 5 min × 4^(n−1) (≤ 24 h); after **6 attempts** the
     event is **`dead`** (dead letter) and a warning with counts is logged;
   - **pending payments**: `pending` > 15 min are re-checked with the adapter's server-side
     `getPaymentStatus` (for Zarinpal: `PaymentVerification`) with backoff 15 min × 2^(n−1)
     (≤ 24 h), up to 10 checks; a settled result updates the payment and applies the lifecycle
     (`verify.<status>` key) in one transaction; an amount mismatch stops the checks
     (`failure_code = amount_mismatch`) and is reported; exhausted checks are reported too;
   - **retention** purge of terminal webhook rows older than 90 days;
   - one log line of counts — the reconciliation report (`webhooksRetried`, `webhooksProcessed`,
     `webhooksDead`, `paymentsChecked`, `paymentsSettled`, `mismatches`, `errors`, `purged`), plus
     a warning when anything is dead or mismatched. No payloads.
   - With every route `none` (`config.anyEnabled = false`) the run returns before touching the
     database.

6. **Zarinpal and Stripe next** (not built here). Stripe: an adapter with `webhooks` +
   `redirect_verify` + `recurring` that calls `verifyWebhookSignature` with `stripe-signature`,
   maps Stripe event types to `PAYMENT_WEBHOOK_KINDS`, and `getPaymentStatus` for the
   reconciliation. Zarinpal: an adapter with `redirect_verify` and **no `webhooks`** — its
   webhook route stays 404, its return callback (P9-08) only reads `Authority` and calls
   `verifyReturn` → `PaymentVerification`, and this job's pending-payment re-check is what settles
   a payer who never returned. IRR amounts stay whole rials (`amount_minor`).

7. **Secrets and logs**: no secret is printed or serialised; signature failures log the provider
   and an error code only; bodies and headers are never logged (`redactPaymentPayload` remains
   the tool when a provider object must be inspected); the stored hash lets support match a
   delivery without keeping its content.

## Consequences

- Forged, tampered, replayed (outside 300 s) or duplicate webhooks change nothing; mismatches are
  dead-lettered or stop checks and are reported by the hourly job. Covered by unit tests (HMAC
  valid / tampered / wrong secret / expired / future / missing / malformed, multiple `v1`,
  rotation, config, redaction) and `payment-webhooks.int.test.ts` (activation, duplicates incl.
  concurrent, forged → 401 with nothing written, 404 for unknown and `none`, origin, 413,
  out-of-order retry, dead letter, amount mismatch, Zarinpal-style pending re-verify, isolation,
  export, cascade, retention) plus a `none` check in `billing.int.test.ts`.
- Payments exist as rows only from checkout (P9-08); until then the tables stay empty in
  production and the job is a no-op.
- Accounting retention conflicts with account deletion: payments cascade with the user today
  (ROADMAP #68).

## Alternatives considered

- **No `payments` table yet** (only webhook rows): cannot map a reference to a user nor find
  pending redirect payments — fails Zarinpal. Rejected.
- **Nest `rawBody: true` globally**: keeps a copy of every request body. Rejected for a path-scoped
  middleware.
- **A dedicated rate-limit class** for webhooks: unnecessary today; revisit with real traffic.
- **Store the raw payload** for replay/debug: PII and card-adjacent data at rest. Rejected; a
  hash plus normalised fields suffice.
- **A separate purge job**: one more schedule for one `DELETE`; folded into the reconciliation.
- **503 for `none`**: suggests a temporary outage and invites retries; 404 chosen.
