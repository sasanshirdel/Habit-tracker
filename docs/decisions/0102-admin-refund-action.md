# ADR-0102: Admin refund action (API) — Owner only for now, step-up, audit in the hold transaction

- **Status:** Accepted (P9-10 part 2, piece A — API only). The Owner-only grant is interim and
  reversible (ROADMAP decision #92; #85 (1) and #91 stay open).
- **Date:** 2026-12-16
- **Backlog:** P9-10 (#86) part 2, P10-08 (#94) part 3. Builds on ADR-0101 (provider refunds,
  `PaymentRefundService.requestRefund`, `payment_refunds`, webhook-driven settlement), ADR-0095 §6
  (refund route deferred until P9-10), ADR-0086 (RBAC, step-up), ADR-0087 (audit log).

## Context

ADR-0101 built Stripe refunds, the refund ledger and settlement by signed webhook, server-side
only. ADR-0095 §6 left the admin route for after that: `payments.refund`, a fresh step-up, a
reason, a request key used as the provider idempotency key, an audit record in the same
transaction, and an amount no larger than what is still refundable. Owner question #85 (1) —
whether Billing Admin refunds without an amount limit and what counts as a "high-value" refund —
is unanswered, and the catalogue still granted `payments.refund` to Owner, Super Admin and
Billing Admin.

## Decision

1. **Routes** (admin API, `/api/v1/admin/billing`, not in OpenAPI — ADR-0005):
   - `POST payments/:paymentId/refunds` (`payments.refund`, catalogue step-up) — body
     `{ amountMinor?, reasonCode?, reason, requestKey }`. `amountMinor` is integer minor units of
     the payment's currency; omitted = everything still refundable, **computed by the server**.
     `reasonCode` is the provider reason enum (`requested_by_customer` default, `duplicate`,
     `fraudulent`), the only reason sent to Stripe. `reason` is the admin's text: one line, 3–200
     characters after normalisation, the shared plain-text rules of `@habit/shared-validation`
     (no HTML-like markup, control or bidi override characters); it goes only into the audit
     record. `requestKey` is a UUID per attempt. Answer: `{ changed, item }` with the refund as
     recorded (`pending` once Stripe accepted it — **never the final state**).
   - `GET payments/:paymentId/refunds` (`payments.read`; 404 for an unknown payment) and
     `GET refunds?limit=` (`payments.read`, newest first, 1–100, default 50). Both reads are
     audited (`admin.billing.records_viewed`, views `payment_refunds` / `refunds`). Views carry
     ids, amounts, statuses, reason code, origin and requester actor string — never the
     idempotency key.
2. **Interim Owner only.** `payments.refund` becomes `ownerOnly` in the permission catalogue and
   leaves the Billing Admin list, so only the Owner holds it until the owner answers #85 (1)
   (decision #92). The step-up requirement is unchanged (`stepUp: true`).
3. **Refusals.** 409 `ADMIN_REFUND_REFUSED` with `details.reason` from the service
   (`provider_not_supported` for Zarinpal, `exceeds_refundable`, `not_refundable`,
   `partial_not_supported`, `request_key_reused`, `provider_refused`, …); 404 for an unknown
   payment; 503 `PAYMENT_UNAVAILABLE` (with `details.refundId`) when Stripe could not be reached —
   the amount stays held and the same request key retries. Bodies that break the schema → 400.
   `ADMIN_REFUND_REFUSED` is a new error code, localised in the admin console (fa / en).
4. **Audit in the hold transaction.** `PaymentRefundService.requestRefund` takes optional hooks
   that run inside its hold transaction: `onHeld` after the `requested` row is written, and
   `onRefused` when the hold refuses (a JavaScript decision, so the transaction is still usable
   and commits only the refusal record). The admin action writes
   `admin.billing.refund_requested` there — `success` with refund id, payment id (target), user
   id, provider, amount, currency, refundable amount before / after, reason code, request key as
   `attemptId`, the admin's reason and role; `refused` with the refusal and the requested amount.
   A reservation therefore never exists without its record, and a failed audit write rolls the
   reservation back. A provider refusal after the hold (the row is then `failed`) is audited
   separately, best effort. No provider payload, idempotency key or e-mail is recorded.
5. **Replay.** The same request key answers the first refund (`changed: false`) and writes
   nothing new; reused for another payment or amount it is refused `request_key_reused`. After an
   outage the retry re-sends the same provider idempotency key (ADR-0101).
6. **Final state stays webhook-driven** (ADR-0101 §5): `succeeded` / `failed` / `canceled`, the
   payment's refunded amount and status and the full-refund lifecycle effect come only from
   signed `refund.*` / `charge.refunded` events.

## Alternatives considered

- **Keep Owner / Super Admin / Billing Admin** (the catalogue as it was) — gives Billing Admin
  unlimited refunds while the limit question is open. Rejected for now; widening is one reviewed
  line once the owner decides.
- **Audit after the hold, in its own write** — a crash between the two could leave a held refund
  without its record. Rejected; the hooks keep both in one transaction.
- **Send the admin's reason to Stripe** — free text to a third party. Rejected (ADR-0101: only
  Stripe's enum).

## Consequences

- An Owner can refund Stripe payments in full or in part through the admin API; Zarinpal refunds
  are refused until #85 (1) is decided. No admin UI yet (piece B), no stuck-refund sweep (later
  PR), no receipts. No migration, job, env var, dependency or OpenAPI change; no payment provider
  activated.
- Super Admin and Billing Admin lose `payments.refund` (no route used it before this change).
