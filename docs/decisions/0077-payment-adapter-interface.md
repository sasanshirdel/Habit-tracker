# ADR-0077: Payment adapter interface with an explicit capability model; no real provider

- **Status:** Accepted (webhook signing of the fake amended by ADR-0078; `getPaymentStatus` input
  and the conformance kit amended by ADR-0079; subscription lookup, portal sessions and webhook
  event context amended by ADR-0080)
- **Date:** 2026-12-05
- **Backlog:** P9-04 (#80). Builds on P9-01 (#77, ADR-0074: prices in integer minor units),
  P9-02 (#78, ADR-0075) and P9-03 (#79, ADR-0076: lifecycle events with `event_key`). Feeds P9-05
  (#81, Iranian gateway), P9-06 (#82, international provider), P9-07 (webhook signatures and
  idempotency), P9-08 (checkout / billing portal) and P9-10 (refunds).
- **Owner questions:** ROADMAP decision #67 (all choices below are interim and reversible).

## Context

PRD §"Dual Payment Architecture" asks for two independent payment channels (Iranian and
international) behind a provider adapter architecture, with business logic never coupled to a
gateway, adapters implementing initiation, verification, lookup, refund, webhooks and renewal
"when supported", and **provider capabilities explicitly modelled** ("do not assume every provider
supports automatic recurring billing"). Money must be integer minor units, never floats, never
silently mixed. Payment security: verify server-side, never trust success redirects, verify
webhook signatures, idempotency, protect credentials.

#80 asks for a provider-agnostic adapter (initiate, verify, lookup, refund, webhook, renewal) with
capability flags, "Payment, PaymentEvent models", idempotency keys, a contract test suite for
adapters, "business logic depends only on the interface" and "never trust client redirects".

**Owner constraint:** no real payment provider — no vendor SDK or HTTP calls, no checkout, no
charging, no new dependencies. Providers are chosen later (#81, #82).

## Decision

1. **A server-only workspace package `@habit/payments`** (same precedent as `@habit/ai`,
   ADR-0061): zod is its only runtime dependency (already in the lockfile); no workspace
   dependency, no vendor SDK, no network code. Architecture rules: `allowedDependencies`
   `'@habit/payments': []`, only `@habit/api` may depend on it, and it is in `serverOnly` so the
   web app (or a package it uses) can never import it.

2. **The `PaymentAdapter` interface** (`src/types.ts`): `createCheckout` (initiate a hosted
   checkout / redirect), `verifyReturn` (server-side verify after the browser returns),
   `getPaymentStatus` (lookup), `refund` (full or partial), `createSubscription` /
   `cancelSubscription` (only with `recurring`), `parseWebhook` (only with `webhooks`; signature
   hook point first). Typed inputs and results; a declined or pending payment is a normal
   `PaymentStatus` (`pending`, `succeeded`, `declined`, `canceled`, `refunded`,
   `partially_refunded`), never an exception. Every mutating input carries an `idempotencyKey`.
   `verifyReturn` takes the `expectedAmount`; a mismatch is `PAYMENT_INVALID_REQUEST`, never a
   success.

3. **Explicit capability model** (`src/capabilities.ts`): each adapter declares a frozen
   `PaymentCapabilityProfile` — `features` (`one_time`, `recurring`, `refund_full`,
   `refund_partial` (implies full), `webhooks`, `redirect_verify`, `native_idempotency`, `trials`,
   `proration`, `customer_portal`), `currencies` (`IRR`, `USD`) and `regions` (informational).
   `defineCapabilities` rejects unknown flags and a profile with neither `redirect_verify` nor
   `webhooks` (it could never confirm a payment). Callers ask `gateway.supports(query)` before
   offering a feature (auto-renew, refund button); the guard `requireCapability` throws
   `CAPABILITY_NOT_SUPPORTED` naming the capability only. **Iran reality** is modelled as a
   profile in tests only — a typical Iranian gateway is `one_time` + `redirect_verify` +
   (at most) `refund_full`, IRR only, no webhooks, no recurring — and the conformance kit runs
   against the fake under that profile. No gateway code exists.

4. **The guarded `PaymentGateway`** (`createPaymentGateway`): business code never calls an
   adapter directly. The gateway answers `PAYMENT_PROVIDER_UNAVAILABLE` for a disabled adapter
   first, then validates the idempotency key (`[A-Za-z0-9._:-]{8,128}`) and money, enforces the
   capabilities each operation needs (checkout: `one_time` + currency; verify: `redirect_verify`;
   partial refund: `refund_partial`; subscriptions: `recurring`; webhooks: `webhooks`), maps
   unknown adapter failures to `PAYMENT_PROVIDER_ERROR` (retryable; no message or payload kept),
   and logs one metadata-only `PaymentCallEvent` (provider, operation, outcome, status, error
   code, currency, duration) per call. Error codes: `PAYMENT_PROVIDER_UNAVAILABLE`,
   `CAPABILITY_NOT_SUPPORTED`, `PAYMENT_INVALID_REQUEST`, `IDEMPOTENCY_KEY_REUSED`,
   `PAYMENT_NOT_FOUND`, `WEBHOOK_SIGNATURE_INVALID`, `WEBHOOK_INVALID_PAYLOAD`,
   `REFUND_EXCEEDS_CAPTURED`, `PAYMENT_PROVIDER_ERROR`.

5. **Money:** `Money = { amountMinor, currency }` with a safe non-negative integer and
   `IRR | USD` (same as ADR-0074; IRR in rials, Toman only for display). `money()`,
   `addMoney` / `subtractMoney` refuse floats, negatives and mixed currencies. No conversion.

6. **Registry and selection** (`src/config.ts`): `PAYMENTS_PROVIDER` (`none` | `fake`) is the
   default provider; `PAYMENTS_PROVIDER_IRR` / `PAYMENTS_PROVIDER_USD` override it per currency
   (the shape #81 and #82 will use side by side). **Default `none` in every environment** — every
   call is `PAYMENT_PROVIDER_UNAVAILABLE`; that is how production runs today. `fake` is accepted
   only with `NODE_ENV=development` or `test`; any other value refuses to boot (API and worker env
   validation, `PAYMENTS_PROVIDER: …`, by name, never by value). `createPaymentRegistry` builds one
   gateway per provider id (shared across currencies) with `forCurrency`, `byProvider` and
   `default`. The API registers it as `PAYMENT_REGISTRY` in `BillingModule`; nothing calls it
   yet (checkout routes are P9-08). Unlike AI (fake by default outside production), payments
   default to `none` even in development so no environment pretends to take money by accident.

7. **Business logic depends only on the interface:** the package does **not export adapter
   classes** — its public surface is the interface, gateway, registry, capability model, money,
   lifecycle mapping, redaction and the conformance kit. The architecture rules (§1) make
   `@habit/payments` server-only and dependency-free, so the only way to a provider is
   `PAYMENT_REGISTRY` → `PaymentGateway`.

8. **Payment / PaymentEvent models — shapes now, tables later.** `PaymentRecord` and
   `PaymentEventRecord` define what a `payments` / `payment_events` table must hold (provider,
   provider reference, purpose, amount + refunded in minor units, status, idempotency key,
   timestamps; event key = lifecycle `event_key`; no card data, no raw payload). **No migration in
   P9-04**: with `none` in production nothing could ever write a row, and the column set depends
   on the chosen providers (authority vs intent ids, settlement data). The first real money flow
   (P9-05 / P9-08) adds the tables with a user FK (cascade), an export decision and the
   reconciliation job. Decision #67 (5) asks the owner to confirm.

9. **Security:** results and errors carry no PAN, CVV, expiry or cardholder data; raw provider
   payloads are never logged. `redactPaymentPayload` (sensitive keys → `[redacted]`, 12–19 digit
   runs → `[pan:****1234]`, bounded depth/size) exists for any future debug path. Return
   parameters from a redirect are never trusted for the outcome — `verifyReturn` decides from a
   server-side lookup; the conformance kit has a "forged paid return stays declined" case.
   Provider credentials: none exist; the plan (SECURITY.md §10 "Payments") is secret manager → server-only
   env, wrapped so it never serialises, rotated, separate sandbox and live keys, activation
   behind human approval (#81 security note).

10. **Lifecycle mapping (P9-03):** `lifecycleEventFor` turns a verified payment or a verified
    webhook into a P9-03 event: initial success → `activate`, renewal success / renewed →
    `renew`, recovery success → `recover`, renewal decline / renewal failed → `payment_failed`,
    full refund → `refund`, provider subscription canceled → `cancel`; pending, canceled checkout,
    declined first payment and partial refunds change nothing. `paymentEventKey(provider, ref,
kind)` gives the lifecycle `event_key` (≤ 198 chars, `pay:<provider>:<ref>:<kind>`), so a
    replayed webhook or a second verify is a lifecycle replay. The API's
    `lifecycleInputForPayment` builds the `SubscriptionLifecycleService.apply` input
    (`source: 'future_provider'`); a unit test asserts every mapped event is a
    `SUBSCRIPTION_EVENTS` member and a legal transition. Nothing invokes it yet (P9-07/P9-08).

11. **Conformance kit:** `paymentAdapterConformance(harness)` returns framework-agnostic cases
    (`{ name, run }`, node:assert) every adapter must pass before registration: profile sanity,
    pending session with redirect and exact integer amount, idempotent replay and
    `IDEMPOTENCY_KEY_REUSED`, input validation, server-side verify, forged return stays declined,
    amount mismatch refused, pending → settled, `PAYMENT_NOT_FOUND`, refunds per declared
    capability, recurring per capability, webhook signature checked before parsing, no card data.
    Unsupported capabilities are asserted to fail `CAPABILITY_NOT_SUPPORTED`. Run against the fake
    with the full profile, the Iran-like profile and USD. Future adapters run it against their
    sandbox via a harness driver (`scriptOutcome`, `settle`, `webhook`).

12. **The fake** (`FakePaymentAdapter`, internal): deterministic sequential references
    (`fake_pay_000001`), redirect host `payments.fake.invalid`, outcomes scripted per reference
    (`succeed`, `decline`, `pending`, `cancel`), `settle` for pending, signed webhooks
    (`x-fake-signature` = SHA-256 of a fixed salt + body — a test hook, not a secret; real HMAC is
    P9-07), in-memory idempotency per operation. Its profile is configurable.

## Consequences

- #81 / #82 each add one adapter, one id in `PAYMENT_PROVIDER_IDS`, one factory, pass the
  conformance kit against the sandbox and ship behind the owner's choice and a security review.
- Until then every environment without `PAYMENTS_PROVIDER=fake` answers
  `PAYMENT_PROVIDER_UNAVAILABLE`; no route exposes payments.
- No schema change, no export change, no new job (worker job count unchanged).
- Idempotency of the fake is in memory per process; real adapters rely on provider keys plus the
  future `payments` table's unique `(provider, idempotency_key)`.

## Alternatives considered

- **A module inside `apps/api`** — cheaper, but the architecture rule "business code depends only
  on the interface" is easier to enforce at a package boundary, and the AI precedent exists.
- **Optional methods on the adapter** — rejected: every method exists and the capability profile
  decides, so callers branch on `supports()` rather than on `typeof adapter.refund`.
- **`payments` / `payment_events` tables now** — deferred (§8): nothing can write them yet.
- **`fake` by default in development** (as AI) — rejected for money (§6).

## Amendment (P9-05, ADR-0079, 2026-12-05)

- `GetPaymentStatusInput` gains an optional `expectedAmount: Money`, validated by the gateway when
  present. An adapter whose provider confirms a payment only by re-sending the amount (Zarinpal's
  PaymentVerification) **requires** it and refuses the call without it (`PAYMENT_INVALID_REQUEST`,
  `required_by_provider`). Callers holding a `payments` row (the reconciliation, the return
  callback) always pass the recorded amount; an adapter that can look a payment up by reference
  alone (the fake, later Stripe) may ignore it. A mismatch is never success.
- The conformance kit passes `expectedAmount` on its status lookups (as the reconciliation does)
  and its "no card data" case now also checks a verified result (masked PAN, card hash).
- The first real adapter, `zarinpal`, is registered (`PAYMENT_PROVIDER_IDS`), so the package now
  contains network code (the built-in `fetch`, no SDK); the `none` default is unchanged.

## Amendment (P9-06, ADR-0080, 2026-12-05)

- Two methods on **every** adapter (the capability decides, as §3 requires — no optional
  methods): `getSubscription({ providerRef })` (needs `recurring`) and
  `createPortalSession({ idempotencyKey, customerRef, returnUrl })` → `{ provider, url }` (needs
  `customer_portal`). The gateway checks the capability (and the key / reference) first; `none`
  answers `PAYMENT_PROVIDER_UNAVAILABLE`, the fake looks its subscriptions up and has no portal,
  Zarinpal refuses both.
- `ProviderSubscription` gains optional `currentPeriodEnd` and `endedAt` (ISO 8601).
- `PaymentWebhookEvent` gains optional context a subscription provider sends: `subscriptionRef`,
  `customerRef`, `paymentKey` (our idempotency key echoed back from provider metadata),
  `relatedRefs` (other provider ids of the same payment), `periodEnd`, and `ignoredReason`.
- `PAYMENT_WEBHOOK_KINDS` gains `subscription.resumed` (→ lifecycle `resume`),
  `subscription.ended` (→ `expire`) and `event.ignored` (a verified event the adapter deliberately
  does not act on; stored as `ignored`, never processed). `PAYMENT_LIFECYCLE_EVENTS` gains
  `resume` and `expire`.
- The second real adapter, `stripe`, is registered (`PAYMENT_PROVIDER_IDS`); the `none` default is
  unchanged.
