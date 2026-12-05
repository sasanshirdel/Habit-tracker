# ADR-0080: Stripe payment adapter (REST over `fetch`, test mode by default), subscription webhooks and eligibility

- **Status:** Accepted
- **Date:** 2026-12-05
- **Backlog:** P9-06 (#82). Builds on P9-04 (#80, ADR-0077: adapter interface, capabilities,
  registry, conformance kit — amended here), P9-07 (#83, ADR-0078: `payments`, signed webhooks,
  hourly reconciliation), P9-05 (#81, ADR-0079: the first real adapter, its mock pattern, the
  return callback and the production refusal flag) and P9-03 (#79, ADR-0076: lifecycle events with
  `event_key`). The checkout routes and billing UI that create `payments` rows and send the browser
  to Stripe are P9-08 (#84); refunds are P9-10; neither is built here.
- **Owner decision:** Stripe chosen for international (USD) payments on 2026-12-05 (ROADMAP #67
  item 2).
- **Owner questions:** ROADMAP decision #70 (every choice below is interim and reversible).

## Context

#82 asks for "the chosen international provider" — a sandbox adapter with recurring billing,
webhooks and a customer portal where the provider has one — and says: **"Do not bypass provider
restrictions; activation requires approval."** Stripe does not serve merchants or customers in
sanctioned jurisdictions, Iran included, so the adapter can be built and tested now, but switching
it on is a business decision with an eligibility checklist (§6).

Stripe documentation read on 2026-12-05 (and the API version used):

- Versioning — <https://docs.stripe.com/api/versioning>: the current version is
  **`2026-11-18.endive`**; requests use the account default unless a `Stripe-Version` header is
  sent; **webhook events use the account default unless an API version is set when the endpoint
  is created**.
- Changelog — <https://docs.stripe.com/changelog>: `2026-09-30.endive` (major release) **removed
  the `payment_method_types` parameter from Checkout Sessions** (we never send it; the mock refuses
  it); monthly releases after it are additive.
- Checkout Sessions — <https://docs.stripe.com/api/checkout/sessions/create>,
  <https://docs.stripe.com/api/checkout/sessions/object>: `mode` `payment` | `subscription`,
  `line_items[][price]` or `[price_data]`, `success_url` (with the `{CHECKOUT_SESSION_ID}`
  template), `cancel_url`, `client_reference_id`, `metadata`, `payment_intent_data[metadata]`,
  `subscription_data[metadata]`; the session's `status` (`open` | `complete` | `expired`),
  `payment_status` (`paid` | `unpaid` | `no_payment_required`), `amount_total`, `currency`,
  `customer`, `subscription`, `invoice`, `payment_intent`, `url`, `expires_at`;
  `POST /v1/checkout/sessions/:id/expire`.
- Subscriptions — <https://docs.stripe.com/api/subscriptions/object>,
  <https://docs.stripe.com/api/subscriptions/update>,
  <https://docs.stripe.com/api/subscriptions/cancel>: `cancel_at_period_end`, `cancel_at`,
  `ended_at`, `metadata`; the period end now lives on the **items**
  (`items.data[].current_period_end`).
- Invoices — <https://docs.stripe.com/api/invoices/object>,
  <https://docs.stripe.com/api/invoice-line-item/object>: `billing_reason`
  (`subscription_create`, `subscription_cycle`, …), `amount_paid`, `amount_due`, `attempt_count`,
  `status`, and the subscription under **`parent.subscription_details.subscription`** with a
  metadata snapshot (`parent.subscription_details.metadata`); line `period.end` is the new
  paid-through date.
- Charges — <https://docs.stripe.com/api/charges/object>: `amount`, `amount_refunded`,
  `refunded`, `payment_intent` — **no invoice field**; Invoice payments —
  <https://docs.stripe.com/api/invoice-payment/list>: `GET /v1/invoice_payments` filtered by
  `payment[type]=payment_intent&payment[payment_intent]=pi_…` links an intent to its invoice.
- Customer portal — <https://docs.stripe.com/api/customer_portal/sessions/create>
  (`customer`, `return_url` → `url`).
- Errors — <https://docs.stripe.com/api/errors>; idempotency —
  <https://docs.stripe.com/api/idempotent_requests> (same key + different parameters is an
  `idempotency_error`).
- Webhooks — <https://docs.stripe.com/webhooks> and <https://docs.stripe.com/webhooks/signature>:
  `Stripe-Signature: t=…,v1=…[,v0=…]` with optional debug entries (`secret=`, `destination=`,
  `payload=`) in any order; HMAC-SHA256 of `"t.body"`; default tolerance 5 minutes; **"Stripe
  doesn't guarantee the delivery of events in the order that they're generated"**; live-mode
  retries for up to three days. Subscription events —
  <https://docs.stripe.com/billing/subscriptions/webhooks>.
- Restrictions — <https://stripe.com/legal/restricted-businesses>: use by persons on US / UK / EU /
  UN sanctions lists is prohibited, and Stripe names prohibited jurisdictions **"including Cuba,
  Iran, North Korea, and Syria, and the Crimea, Donetsk, and Luhansk regions"**; supported
  merchant countries — <https://stripe.com/global> (Iran is not one).

## Decision

### 1. One adapter, `stripe`, over the built-in `fetch` — no SDK, no dependency

`packages/payments/src/adapters/stripe.ts` speaks the REST API directly: base
`https://api.stripe.com` (fixed, never user-supplied), form-encoded bodies (`formEncode`,
`a[b][0][c]=v`), `Authorization: Bearer <key>`, **`Stripe-Version: 2026-11-18.endive`**, an
`Idempotency-Key` on every POST (`habit-<operation>:<our key>`), `redirect: 'error'` and a hard
`AbortSignal.timeout` (`PAYMENTS_STRIPE_TIMEOUT_MS`, default 10 s). The adapter class stays
internal; business code reaches it only through `PAYMENT_REGISTRY` → `PaymentGateway`.

Capabilities: `one_time`, `recurring`, `webhooks`, `redirect_verify`, `native_idempotency`,
`customer_portal`; currency **USD** only; no regions declared (eligibility is the merchant's,
§6). **Not** declared: `refund_full` / `refund_partial` (P9-10), `trials`, `proration`.

| Call                               | Stripe                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createCheckout`                   | `POST /v1/checkout/sessions` `mode=payment`, one line with inline `price_data` (`usd`, our exact `unit_amount`, product name), `success_url=<return>?session_id={CHECKOUT_SESSION_ID}`, `cancel_url=<return>`, `client_reference_id`, `metadata.habit_key` / `habit_purpose`, `payment_intent_data.metadata.habit_key`                                                                                                                                                                                                                        |
| `createSubscription`               | `GET /v1/prices/:id` for the interval's configured price — refused (`price_mismatch`) unless active, `usd`, our `unit_amount`, our interval, count 1 — then `POST /v1/checkout/sessions` `mode=subscription`, `line_items[0][price]`, `subscription_data.metadata.habit_key`                                                                                                                                                                                                                                                                  |
| `verifyReturn`, `getPaymentStatus` | `cs_…`: `GET /v1/checkout/sessions/:id?expand[]=payment_intent` — `complete` + `paid` / `no_payment_required` → `succeeded`; an intent back at `requires_payment_method` with `last_payment_error` → `declined` (its `decline_code`); `expired` → `canceled`; else `pending`. `in_…`: `GET /v1/invoices/:id` — `paid` → `succeeded`, `open` with attempts → `declined`, `void` → `canceled`, `uncollectible` → `declined`. Amount and currency must equal `expectedAmount` (else `PAYMENT_INVALID_REQUEST` `amount_mismatch`, never success). |
| `cancelSubscription`               | `sub_…`: `POST /v1/subscriptions/:id cancel_at_period_end=true` (the plan stays until the period end — the lifecycle's `cancel`); `cs_…`: cancels the subscription the session created, or **expires** a session never completed                                                                                                                                                                                                                                                                                                              |
| `getSubscription` (new)            | `GET /v1/subscriptions/:id` (or via the session) → status (`canceled` when ended or cancel scheduled), `currentPeriodEnd` from the items, `endedAt`                                                                                                                                                                                                                                                                                                                                                                                           |
| `createPortalSession` (new)        | `POST /v1/billing_portal/sessions` (`customer`, `return_url`) → short-lived URL (never logged or stored)                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `refund`                           | `CAPABILITY_NOT_SUPPORTED` (P9-10); Dashboard refunds still arrive as `charge.refunded`                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

The browser's `session_id` only identifies the session; the outcome always comes from Stripe's own
answer (conformance-tested: a forged "paid" return stays declined).

### 2. API version pinning

Requests send `Stripe-Version: 2026-11-18.endive`; the **webhook endpoint must be created with
the same API version** (Stripe otherwise sends events in the account's default version, whose
shapes may differ). Upgrading is a deliberate change: bump `STRIPE_API_VERSION`, re-read the
changelog, update the mock and tests, and recreate (or update) the endpoint's version.

### 3. Configuration and the production refusal (activation requires approval)

`PAYMENTS_PROVIDER_USD=stripe` routes USD to Stripe (IRR stays on Zarinpal or `none`;
`PAYMENTS_PROVIDER_IRR=stripe` is refused).

- `PAYMENTS_STRIPE_SECRET_KEY` — required; must be `sk_test_…` or `rk_test_…` (restricted keys
  recommended) in test mode, the `_live_` forms in live mode. Validated in
  `resolvePaymentsConfig` without echoing it (zod sees a plain string), held non-enumerable on the
  config and in a private adapter field, sent only in the `Authorization` header to
  `api.stripe.com`, never in results, errors or logs.
- `PAYMENTS_STRIPE_WEBHOOK_SECRET` — required; one or more `whsec_…` endpoint secrets,
  comma-separated: during a rotation both old and new verify (the helper already accepts several
  secrets and several `v1` values). Non-enumerable, never logged.
- `PAYMENTS_STRIPE_PRICE_PRO_MONTHLY`, `PAYMENTS_STRIPE_PRICE_PRO_YEARLY` — `price_…` ids of the
  USD prices matching the catalogue (`pro`: 499 / month, 3 999 / year). Optional; a subscription
  for an unconfigured interval is refused (`price_not_configured`).
- `PAYMENTS_STRIPE_MODE` — `test` (default) | `live`.
- **`live` mode, or a live key, refuses to boot unless `PAYMENTS_STRIPE_PRODUCTION_APPROVED=true`**
  — set only by the owner after §6. The key's mode must match `PAYMENTS_STRIPE_MODE`. Test mode
  is refused with `NODE_ENV=production` (test payments must never grant real entitlements; same
  rule as Zarinpal's sandbox — see ROADMAP #70 for staging).
- `PAYMENTS_STRIPE_TIMEOUT_MS` — 1 000–30 000 (default 10 000).

The API and the worker validate the same shape (`paymentsEnvShape` + `resolvePaymentsConfig`), so
both refuse to start on a bad configuration; messages name settings only.

### 4. Errors

| Stripe                                                           | `PaymentError`                                                                         |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| network failure / timeout                                        | `PAYMENT_PROVIDER_UNAVAILABLE` (retryable)                                             |
| 429, `rate_limit`, `lock_timeout`                                | `PAYMENT_PROVIDER_UNAVAILABLE` (`rate_limited`, retryable)                             |
| 401 / 403 / `authentication_error`                               | `PAYMENT_PROVIDER_UNAVAILABLE` (`key_rejected`, not retryable — a human fixes the key) |
| `idempotency_error` / 409                                        | `IDEMPOTENCY_KEY_REUSED`                                                               |
| 404 / `resource_missing`                                         | `PAYMENT_NOT_FOUND`                                                                    |
| `charge_already_refunded`, `amount_too_large`                    | `REFUND_EXCEEDS_CAPTURED`                                                              |
| 5xx / `api_error`                                                | `PAYMENT_PROVIDER_UNAVAILABLE` (`http_error`, retryable)                               |
| `card_error` (not expected: we never charge a card directly)     | `PAYMENT_PROVIDER_ERROR` (`card_error`, with `declineCode`)                            |
| `invalid_request_error` / 400                                    | `PAYMENT_INVALID_REQUEST` (`provider_validation`, `stripeCode`, `param`)               |
| a 2xx that is not a JSON object, a wrong amount on a new session | `PAYMENT_PROVIDER_ERROR` (`malformed_response` / `amount_mismatch`)                    |

Details carry Stripe's short enums only (`stripeType`, `stripeCode`, `declineCode`, `param`,
`httpStatus`) — **never Stripe's `message`**, a header, the key or a payload. Declines on a
status lookup are outcomes (`declined` + `failureCode`), not errors.

### 5. Webhooks: mapping, resolution, out-of-order delivery

`verifyWebhook` uses the generic helper with header `stripe-signature` (unknown entries, `v0` and
the debug entries ignored; 300 s tolerance; constant time). `parseWebhook` verifies first, then
maps (pure `parseStripeEvent`):

| Stripe event                                                                                                                        | kind (purpose)                                        | ref                                                 |
| ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | --------------------------------------------------- |
| `checkout.session.completed` (paid / no payment required)                                                                           | `payment.succeeded` (initial)                         | `cs_…`                                              |
| `checkout.session.completed` (unpaid, async methods)                                                                                | `payment.pending`                                     | `cs_…`                                              |
| `checkout.session.async_payment_succeeded` / `_failed`                                                                              | `payment.succeeded` / `payment.declined`              | `cs_…`                                              |
| `invoice.paid` `subscription_create`                                                                                                | `payment.succeeded` (initial)                         | `in_…`                                              |
| `invoice.paid` `subscription_cycle` (**renewals**)                                                                                  | `payment.succeeded` (renewal) → `renew`               | `in_…`                                              |
| `invoice.payment_failed` `subscription_cycle`                                                                                       | `payment.declined` (renewal) → `payment_failed`       | `in_…`                                              |
| `customer.subscription.updated`, cancel newly scheduled                                                                             | `subscription.canceled` → `cancel`                    | `sub_…`                                             |
| `customer.subscription.updated`, scheduled cancel undone                                                                            | `subscription.resumed` → `resume`                     | `sub_…`                                             |
| `customer.subscription.deleted`                                                                                                     | `subscription.ended` → `expire`                       | `sub_…`                                             |
| `charge.refunded` with `refunded: true`                                                                                             | `payment.refunded` → `refund`                         | `pi_…` (+ its invoice, one `invoice_payments` read) |
| every other type; partial refunds; a first-invoice failure; other billing reasons; non-USD; an event of the other mode (`livemode`) | `event.ignored` (stored as `ignored` with the reason) | object id                                           |

Events carry the context Stripe gives — subscription and customer ids, **our idempotency key
echoed back** from `metadata.habit_key` (session, intent, subscription and the invoice's
subscription snapshot), related ids (the session's invoice / payment intent) and the period end —
stored on the `payment_webhook_events` row (no body, ever). `PaymentWebhookService` then, in the
same transaction as before (ADR-0078):

1. **Resolves the payment** by its reference or a related one (in `payments.provider_ref` or the
   new `payment_ref_aliases`), then — for an initial payment — by our idempotency key. So an
   `invoice.paid` for the first invoice that arrives **before** `checkout.session.completed`
   activates the plan, and the later checkout event is stale (`stale_status`, ignored).
2. **Maps the provider subscription** (`payment_subscriptions`: user, initial payment, plan,
   recurring amount and currency, customer, status, period end) whenever an event about the
   initial payment is processed — also when the return callback settled it first.
3. **Renewals** (and failed renewals) name only the subscription: a new `payments` row (purpose
   `renewal`, the invoice as reference, the line's period end) is created for the mapping's user
   **only if the amount and currency equal the mapping's** — otherwise dead-lettered
   (`amount_mismatch`), never renewed. A renewal that arrives before the mapping is retried
   (`unknown_reference`) by the hourly reconciliation.
4. **Subscription-level events** apply `cancel` / `resume` / `expire` to the mapping's user with an
   event key from the Stripe event id (a second cancel after a resume is a new event); an event
   older than the newest one applied to that subscription is ignored (`stale_event`), so a late
   "resume" cannot undo a newer cancel.
5. **State-aware lifecycle:** a renewal paid while `past_due` is a `recover`; `payment_failed`
   outside `active`, and a cancel / resume / expire the current state does not allow, are recorded
   as `ignored` (`lifecycle_invalid_transition`); "no subscription yet" is **retried** (the
   activation may still be on its way) and dead-lettered after 6 attempts.
6. A verified event whose adapter lookup fails (the refund → invoice read) answers **503** and
   stores nothing; Stripe retries the delivery.

Duplicates are still stopped by the unique `(provider, provider_event_id)`; amounts still must
match the recorded payment; statuses still move forward only.

### 6. Eligibility checklist (before `PAYMENTS_STRIPE_PRODUCTION_APPROVED=true`)

Stripe's terms decide who may use it; this code adds **no geo-blocking workaround, VPN, proxy,
foreign-entity front or KYC shortcut**, and none may be added. The owner confirms each item:

1. **Legal entity in a Stripe-supported country** (<https://stripe.com/global>) that owns the
   Stripe account and passes Stripe's own onboarding (KYC/KYB) truthfully — Iran is not a
   supported country, and a person or entity in, or acting for, a sanctioned jurisdiction may not
   use Stripe.
2. **Bank account** for payouts in the entity's name, in a supported country and currency.
3. **Merchant of record and tax:** with plain Stripe, the entity is the merchant of record and owes
   sales tax / VAT / GST where it sells (registration, collection, filing). Decide between
   **Stripe Tax** on our own registrations, or a **merchant-of-record** service that takes that on
   (Stripe's Managed Payments — Checkout exposes a `managed_payments` option — or a Paddle-style
   reseller; a different adapter if not Stripe). Until decided, prices are tax-exclusive and no
   tax is calculated.
4. **No use for sanctioned regions or persons:** Stripe's Radar / onboarding enforce its own
   restrictions; we do not try to route around a refusal. Whether the product shows the USD/Stripe
   option to users whose locale or billing country is in a prohibited jurisdiction (the IRR /
   Zarinpal route exists for Iran) is an owner question (#70) — a product choice, not a bypass.
5. **Published terms, refund policy and privacy notice** in the sold languages; Stripe's
   customer-portal settings (cancel at period end, update card) configured to match.
6. **Webhook endpoint** `https://<api>/api/v1/billing/webhooks/stripe` created with API version
   `2026-11-18.endive` and the eight event types in §5; its `whsec_` secret in the secret manager.
7. **Live prices** created in Stripe matching the catalogue exactly (USD 4.99 / month, 39.99 /
   year) and their ids configured.
8. **Checkout UI shipped** (P9-08) and a low-value live purchase refunded end to end.

### 7. Data

Migration `20270103090000_stripe_subscriptions`:

- `payment_subscriptions` — direct user FK `ON DELETE CASCADE`; provider, `subscription_ref`
  (unique per provider), `customer_ref`, initial payment FK (`SET NULL`), plan key, recurring
  amount and currency, status (`active` | `cancel_scheduled` | `ended`), period end, newest event
  time; **exported** in the `billing` section (`paymentSubscriptions`).
- `payment_ref_aliases` — other provider ids of a payment (invoice, payment intent); payment and
  user FKs cascade; unique per provider; **not exported** (a lookup index of exported payments).
- `payment_webhook_events` gains `subscription_ref`, `customer_ref`, `payment_key`,
  `related_refs` (≤ 8) and `period_ends_at`, and the kinds `subscription.resumed`,
  `subscription.ended`, `event.ignored`. Still no body; still not exported.

Identifiers ≤ 63 characters; `prisma migrate diff` clean. No card data anywhere (Checkout is
Stripe-hosted; SAQ A scope).

### 8. Tests — no network anywhere

- `createStripeTestMock` (exported for tests only): a `fetch` stand-in for `api.stripe.com` that
  checks the Bearer key and the pinned version, insists on idempotency keys (replay = same
  response; same key + different body = `idempotency_error`), refuses `payment_method_types`, and
  models sessions, intents, customers, subscriptions, invoices and invoice payments, plus fault
  injection. It builds Stripe-shaped events from its state and signs them like Stripe.
- Unit (`stripe.test.ts`): the conformance kit (USD), request shapes, price checks, status
  mapping, the error table, secrets never in errors / JSON, Stripe-Signature with Stripe's real
  format (v0, several v1, debug entries, rotation, tolerance), every event mapping, config
  refusals. `env.test.ts`: live / live-key refusal without approval, test mode in production.
- Integration (`payment-stripe.int.test.ts`, PostgreSQL + Redis, mock fetch): subscribe →
  `checkout.session.completed` → pro → renewal `invoice.paid` → cancel → deleted → expired;
  resume; replay; out of order (first invoice before checkout; renewal and end before activation,
  then reconciliation); stale subscription event; failed renewal → `past_due` → recovered; renewal
  amount mismatch → dead; bad signature / old timestamp / unknown secret → 401, rotation;
  ignored types and partial refunds; full refund → `refunded`; refund lookup outage → 503; return
  callback; export.

## Consequences

- USD subscriptions can be exercised end to end in test mode once P9-08 exists; production stays
  `none` until the owner completes §6 and sets the approval flag.
- Two more tables and five columns; the webhook service is more general (resolution, mapping,
  state awareness) and the fake's behaviour is unchanged.
- ADR-0077 is amended: `getSubscription` / `createPortalSession` on every adapter (the
  capability decides — `recurring` / `customer_portal`; `none`, the fake and Zarinpal refuse),
  optional event context on `PaymentWebhookEvent`, three new webhook kinds and two lifecycle
  mappings (`resume`, `expire`).
- Upgrading Stripe's API version is a code change (§2).
- Raw webhook bodies are still capped at 64 KiB (ADR-0078); a Stripe event larger than that (an
  invoice with very many lines) would be refused with 413 — not expected for one subscription item.

## Alternatives considered

- **The `stripe` npm SDK** — rejected: the issue and ADR-0077 forbid vendor SDKs and new
  dependencies; we use eight endpoints, and the SDK's webhook helper is the same HMAC we already
  have.
- **Resolving renewals by listing Stripe objects at webhook time** — rejected: makes processing
  depend on Stripe's availability; we keep a local mapping instead and read Stripe only for the
  refund → invoice link (deferred with 503 when Stripe is down).
- **Charging through Payment Intents / Elements** — rejected for now: hosted Checkout keeps card
  data off our pages (SAQ A) and gives 3-D Secure, wallets and receipts for free.
- **Trusting `checkout.session.completed` alone** — rejected: Stripe does not order deliveries;
  the first invoice, the return callback and the reconciliation can each settle the payment.
