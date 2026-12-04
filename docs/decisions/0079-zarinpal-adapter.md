# ADR-0079: Zarinpal payment adapter (REST v4, sandbox by default) and the provider return callback

- **Status:** Accepted
- **Date:** 2026-12-05
- **Backlog:** P9-05 (#81). Builds on P9-04 (#80, ADR-0077: adapter interface, capabilities,
  registry, conformance kit), P9-07 (#83, ADR-0078: `payments` table, hourly reconciliation) and
  P9-03 (#79, ADR-0076: lifecycle events with `event_key`). The checkout routes and billing UI that
  create `payments` rows and send the browser to Zarinpal are P9-08 (#84), not built here.
- **Owner decision:** Zarinpal chosen on 2026-12-05 (ROADMAP #67 item 1).
- **Owner questions:** ROADMAP decision #69 (all choices below are interim and reversible).

## Context

#81 asks for "the chosen Iranian gateway with server-side verification; IRR minor units, Toman
presentation", a manual renewal flow when there is no recurring billing, an eligibility checklist
before activation, credentials in a secret manager and activation behind human approval, tested
against a sandbox or mocks ("sandbox purchase → verified → entitlement granted").

Zarinpal's documented REST v4 flow (pages read on 2026-12-05):

- Connection guide — <https://www.zarinpal.com/docs/paymentGateway/connectToGateway.html>:
  `POST https://payment.zarinpal.com/pg/v4/payment/request.json` with `merchant_id` (36-char),
  `amount` (integer), optional `currency` (`IRR` | `IRT`), `description`, `callback_url`,
  `metadata` (`mobile`, `email`, `order_id`) → `data.code = 100` and `data.authority`; the browser
  goes to `https://payment.zarinpal.com/pg/StartPay/{authority}`; Zarinpal returns it to
  `callback_url?Authority=…&Status=OK|NOK`; `POST /pg/v4/payment/verify.json` (`merchant_id`,
  `amount`, `authority`) → `100` paid (once), `101` already verified, plus `ref_id`, a masked
  `card_pan` and `card_hash`.
- Sandbox — <https://www.zarinpal.com/docs/paymentGateway/sandBox.html>: same paths on
  `https://sandbox.zarinpal.com`; any UUID as merchant id; sandbox authorities start with `S`.
- Error list — <https://www.zarinpal.com/docs/paymentGateway/errorList.html>: `-9` validation,
  `-10`/`-11` merchant or IP, `-12` too many attempts, `-13`…`-19` limits, callback domain (`-14`),
  suspension and account level, `-40`/`-41` request extras and the 100,000,000 Toman maximum,
  `-50` amount differs on verify, `-51` not paid, `-52` unexpected, `-53` another merchant's
  session, `-54` invalid authority, `-55` not found, `-60`…`-63` reverse.
- Inquiry — <https://www.zarinpal.com/docs/paymentGateway/otherMethods/Inquiry.html>:
  `POST /pg/v4/payment/inquiry.json` (`merchant_id`, `authority`) → `VERIFIED`, `PAID`, `IN_BANK`,
  `FAILED`, `REVERSED`; "never use it to confirm a payment".
- Currency — <https://www.zarinpal.com/docs/paymentGateway/moreFeatures/currency.html>: `currency`
  makes the unit explicit (`IRT` = Toman).
- Verification mode — <https://www.zarinpal.com/docs/paymentGateway/moreFeatures/session-validation.html>:
  `metadata.auto_verify` overrides the panel; with `false` only our verify settles a payment, and
  an unverified payment is returned to the payer.
- Reverse — <https://www.zarinpal.com/docs/paymentGateway/moreFeatures/reverse.html>: a full
  reversal within 30 minutes of a successful payment, only from a whitelisted server IP.

Zarinpal has **no signed webhooks** and **no recurring billing**; refunds are limited to that
30-minute reversal (otherwise a manual settlement through the Zarinpal panel or support).

Owner constraints for this item: Node's built-in `fetch`, **no SDK and no new dependency**, no
checkout UI, no real network in CI, production only with explicit owner approval.

## Decision

1. **Adapter** `zarinpal` in `@habit/payments` (`adapters/zarinpal.ts`, class internal like every
   adapter; registered in `PAYMENT_PROVIDER_IDS` / `PAYMENT_ADAPTERS`). Capabilities:
   `one_time` + `redirect_verify`, currency **IRR only**, region IR — **no** `webhooks`,
   `recurring`, `refund_full`, `refund_partial`, `native_idempotency`. The guarded gateway
   therefore refuses refunds, subscriptions and webhooks with `CAPABILITY_NOT_SUPPORTED` before
   any HTTP call, and the P9-07 webhook route answers **404** for `zarinpal`.
   - `createCheckout` → `request.json` with `merchant_id`, the integer amount, the **explicit
     `currency`**, `callback_url` (= `returnUrl`; https required in production, http allowed in
     sandbox), `description` (≤ 500, default "Habit Tracker subscription") and
     `metadata { order_id: <our opaque reference>, auto_verify: false }` — no mobile, no email.
     Returns `redirectUrl = <host>/pg/StartPay/<authority>`, `providerRef = authority`,
     `expiresAt = null` (Zarinpal documents no expiry).
   - `verifyReturn` and `getPaymentStatus` → `verify.json` with **our recorded amount**:
     `100`/`101` → `succeeded` (`traceId = ref_id`; `card_pan`, `card_hash` and fees are dropped
     on the spot); `-50` → `PAYMENT_INVALID_REQUEST` `amount_mismatch` (never success); `-51` →
     `inquiry.json`: `IN_BANK` (or a `PAID`/`VERIFIED` race) → `pending`, `FAILED` → `declined`
     (`payment_failed`), `REVERSED` → `canceled` (`reversed`; only reachable for a payment we
     never verified, so never granted). `returnParams` (Authority, Status) are not read.
   - `auto_verify: false`: capture happens only through our verify with our amount, so a payment
     whose amount differs is never captured and goes back to the payer.
   - **Idempotency**: Zarinpal has no idempotency keys. `createCheckout` replays per key in a
     bounded in-process map (1,000 entries, 1 h; concurrent duplicates share one request; a failed
     request may be retried); the durable guard is `payments.idempotency_key` (unique) written by
     the checkout (P9-08). Verify is idempotent at Zarinpal (`101`). A local authority → amount map
     refuses a mismatching verify before any call.
   - **Transport**: one JSON `POST` per call, `redirect: 'error'`, `AbortSignal.timeout`
     (`PAYMENTS_ZARINPAL_TIMEOUT_MS`, default 10 s, 1–30 s). The global `fetch` is looked up at
     call time so tests can stub it; the adapter takes an injected `fetch` in unit tests.

2. **Money and currency**: we keep **IRR in whole rials** (`amount_minor`, ADR-0074/0077). The
   currency sent to Zarinpal is **always explicit**: `PAYMENTS_ZARINPAL_CURRENCY=IRR` (default;
   rials on the wire) or `IRT` (Toman = rials ÷ 10, refused with `not_whole_toman` unless whole).
   Verify sends the amount in the same unit as the request. Amounts above Zarinpal's maximum
   (1,000,000,000 rials) are refused locally. **Toman is presentation only** (the UI shows
   rials ÷ 10, P9-08); nothing stores or computes in Toman.

3. **Return callback** `GET /api/v1/billing/callback/:provider` (`PaymentCallbackController`,
   `PaymentCallbackService`), today only `zarinpal` (`?Authority=…&Status=…`):
   - `@Public()` (the payer may return without a live session; the outcome never depends on who
     asks), a safe `GET` for the origin layer, route-guards allow-list, rate-limit `default`,
     `@ApiExclude()` (a browser redirect target; OpenAPI lists unchanged).
   - **404** unless the provider has a known return parameter and is configured (default or a
     currency route), enabled and `redirect_verify` — always 404 with `none`.
   - The query is **never trusted**: `Status` is ignored; `Authority` must match
     `^[A-Za-z0-9]{8,64}$` and only finds our `payments` row by `(provider, provider_ref)`. A
     malformed, repeated or unknown reference → `failed`, nothing written, no Zarinpal call.
   - A row already paid (`succeeded`, `partially_refunded`, `refunded`) or dead-lettered
     (`amount_mismatch`) is answered from the row without a call. Otherwise a fresh server-side
     `verifyReturn` with the recorded amount, then **one transaction**: lock the row `FOR UPDATE`,
     re-check the amount, move the status **forward only** (`isForward`), and apply the lifecycle
     event from `lifecycleInputForPayment` (`pay:zarinpal:<authority>:verify.succeeded` — the same
     key the reconciliation uses), through the shared `applySettlementIn` helper. A reload, two
     concurrent returns, or a return racing the reconciliation grant exactly once.
   - An amount mismatch (Zarinpal `-50` or our own check) is **dead-lettered**: status untouched
     (`pending`, never paid), `failure_code = amount_mismatch`, `check_attempts` set to the limit
     so no later check runs; the reconciliation warning reports it.
   - A provider failure (timeout, outage, `-52`) changes nothing: the row stays `pending` and the
     reconciliation re-verifies it.
   - Answer: **303** to `WEB_APP_URL/settings?payment=succeeded|pending|failed`, `Cache-Control:
no-store`; nothing from the query is echoed. The API now reads `WEB_APP_URL` (same rules as
     the worker's: https, or http on loopback, origin only). The billing UI that reads `payment`
     is P9-08.

4. **Error mapping** (`PaymentError`, ADR-0077 §4; details carry `zarinpalCode`, never a body):

   | Zarinpal / transport                   | `PaymentError`                                       | retryable |
   | -------------------------------------- | ---------------------------------------------------- | --------- |
   | network failure / timeout              | `PAYMENT_PROVIDER_UNAVAILABLE` (`network`/`timeout`) | yes       |
   | HTTP 5xx / 429 without a Zarinpal code | `PAYMENT_PROVIDER_UNAVAILABLE` (`http_error`)        | yes       |
   | non-JSON / unknown body                | `PAYMENT_PROVIDER_ERROR` (`malformed_response`)      | yes       |
   | `-9`, `-40`, `-41`                     | `PAYMENT_INVALID_REQUEST` (`provider_validation`)    | no        |
   | `-12`                                  | `PAYMENT_PROVIDER_UNAVAILABLE` (`rate_limited`)      | yes       |
   | `-10`, `-11`, `-13`…`-19`              | `PAYMENT_PROVIDER_UNAVAILABLE` (`merchant_rejected`) | no        |
   | `-50`                                  | `PAYMENT_INVALID_REQUEST` (`amount_mismatch`)        | no        |
   | `-51`                                  | not an error: inquiry decides the status             | —         |
   | `-53`, `-54`, `-55`                    | `PAYMENT_NOT_FOUND`                                  | no        |
   | `-52`, anything else                   | `PAYMENT_PROVIDER_ERROR` (`provider_error`)          | `-52` yes |

5. **Configuration** (`paymentsEnvShape`, read by the API and the worker):
   - Route Iran with `PAYMENTS_PROVIDER_IRR=zarinpal` (USD stays on its own route;
     `PAYMENTS_PROVIDER_USD=zarinpal` refuses to boot — IRR only).
   - `PAYMENTS_ZARINPAL_MERCHANT_ID` — **required**, must be a 36-char UUID, validated by
     `resolvePaymentsConfig` (not by the schema, so no validation error can echo it), stored
     non-enumerable on the config and in a private field of the adapter, sent only in request
     bodies to the configured Zarinpal host, never logged, never in a result or an error
     (`redactPaymentPayload` already redacts `merchant_id`). Kept in the secret manager.
   - `PAYMENTS_ZARINPAL_MODE` — `sandbox` (**default**) → `sandbox.zarinpal.com`; `production` →
     `payment.zarinpal.com`.
   - **Production refuses to boot** unless `PAYMENTS_ZARINPAL_PRODUCTION_APPROVED=true`. Only the
     owner sets it, after the eligibility checklist (§6). The message names settings only.
   - **Sandbox refuses `NODE_ENV=production`**: a sandbox payment would grant a real entitlement.
   - `PAYMENTS_ZARINPAL_CURRENCY` (`IRR` default | `IRT`), `PAYMENTS_ZARINPAL_TIMEOUT_MS`.
   - With the default `PAYMENTS_PROVIDER=none` nothing changes anywhere.

6. **Activation needs human approval** — the eligibility checklist the owner completes before
   setting `PAYMENTS_ZARINPAL_PRODUCTION_APPROVED=true` (ROADMAP #69):
   1. A Zarinpal merchant account at the required level (silver or above; errors `-16`/`-17`),
      with the business's legal identity and settlement bank account (Sheba) verified.
   2. **eNamad** (اینماد) trust seal for the production domain, and any other licence Zarinpal or
      Shaparak requires for subscriptions/digital services.
   3. The **callback domain** registered on the terminal (error `-14`) and equal to the API's
      public origin; the server IP whitelisted if reversals (`reverse.json`) will be used.
   4. Terms of service, refund policy and privacy notice published in Persian, with the Toman
      prices shown as charged.
   5. Real IRR prices published in the plan catalog (ROADMAP #64 item 3; today placeholders).
   6. The checkout and billing UI (P9-08) shipped, and the merchant id stored in the secret
      manager for production only.
   7. A low-value live test purchase verified end to end, then reversed within 30 minutes.

7. **Renewal is manual** (no recurring): each period is a new one-time payment (`purpose =
renewal`), granted through the same verify path (`renew` lifecycle event); the lifecycle's
   grace handles late payers (ADR-0076). Prompting for renewal is P9-08.

8. **Contract change (ADR-0077 amendment)**: `GetPaymentStatusInput` gains optional
   `expectedAmount`, validated by the gateway when present. Zarinpal requires it (verify needs the
   amount) and refuses without it; the reconciliation now always passes the recorded amount and
   treats an `amount_mismatch` error like a mismatching answer. The conformance kit passes it on
   status lookups and now also checks that a verified result carries no card data.

9. **Reconciliation fix**: a mismatch now sets `check_attempts` to the limit so the hourly job
   really stops checking (before, `next_check_at = NULL` alone made the row due again).

10. **Tests, no network**: an in-memory Zarinpal sandbox stand-in (`createZarinpalSandboxMock`,
    a `fetch` implementation exported for tests only) answers the real requests with Zarinpal's
    documented bodies and error shapes. Unit tests (`zarinpal.test.ts`): request body and explicit
    currency (IRR / IRT), hosts, https rule, maximum, idempotent replay, verify 100/101, forged
    `Status`, IN_BANK / FAILED / REVERSED, amount mismatch (local and `-50`), not found, timeouts,
    every error code, reply shapes, no merchant id or card data anywhere, configuration rules; the
    13-check conformance kit with IRR and IRT on the wire. Integration
    (`payment-zarinpal.int.test.ts`, `globalThis.fetch` stubbed for the Zarinpal hosts only):
    sandbox purchase → callback → verified → pro granted once (reloads, concurrent returns),
    forged `Status=OK`, real payment with `NOK`, pending payer, unknown / malformed / repeated
    references, amount mismatch dead-lettered, outage then reconciliation, payer who never
    returns, 404 for the webhook route and other providers.

## Consequences

- With `PAYMENTS_PROVIDER_IRR=zarinpal` in development/test, an IRR checkout can be created and
  settled against the sandbox; production stays impossible until the owner approves.
- Nothing creates `payments` rows in production yet (P9-08); no migration, no new job (worker job
  count stays 14), no export change, no OpenAPI change, no new dependency.
- Refunds of Zarinpal payments are outside the app: a reversal within 30 minutes (needs IP
  whitelisting, not built) or a manual settlement; the P9-10 refund workflow will record them.
- The bank `ref_id` is returned as `traceId` but not stored (no column); support finds a payment
  by its authority in the Zarinpal panel. Storing it is a small follow-up migration if wanted.

## Alternatives considered

- **An SDK** (community Node packages) — rejected: owner constraint, supply-chain risk, and the
  three endpoints are trivial over `fetch`.
- **Trust `Status=OK` and skip verify on `NOK`** (Zarinpal's own sample) — rejected: the query is
  attacker-controlled; we always verify, which is harmless on an unpaid authority (`-51`).
- **Inquiry instead of verify for status lookups** — rejected: inquiry cannot capture a payment;
  with `auto_verify: false` a paid but unverified payment would be returned to the payer.
- **`auto_verify` left to the panel** — rejected: a panel change could make Zarinpal capture an
  amount we would refuse.
- **Callback redirects to a web page that calls the API** — rejected for now: the server-side
  callback keeps the verify independent of the browser and of a session; P9-08 can add a status
  endpoint for the page.
- **Allow sandbox under `NODE_ENV=production`** (e.g. staging) — rejected by default; an explicit
  staging flag can be added if the owner wants a sandbox staging (ROADMAP #69).
