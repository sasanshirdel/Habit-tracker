# ADR-0101: Refunds through the provider layer — Stripe full / partial refunds, a refund ledger and webhook-driven settlement

- **Status:** Accepted (P9-10 part 1). Every policy choice below is interim and reversible
  (ROADMAP decision #91; the open items of decisions #72 and #85 stay open).
- **Date:** 2026-12-15
- **Backlog:** P9-10 (#86). Builds on ADR-0076 (lifecycle: `refund` → `refunded`), ADR-0077
  (adapter interface: `refund()`, `refund_full` / `refund_partial`), ADR-0078 (webhooks,
  idempotency, dead letters), ADR-0080 (Stripe adapter), ADR-0081 (coupons), ADR-0082 (checkout),
  ADR-0092 / ADR-0095 (billing administration; refunds deferred to "P9-10 first, then the admin
  route").

## Context

The provider abstraction has had `refund()` since P9-04, but only the in-memory fake implemented
it. The Stripe adapter declared no refund capability; a full refund made in the Stripe Dashboard
reached us as `charge.refunded` and withdrew the plan (P9-06), while a partial one was stored as
`ignored` (`partial_refund`). Zarinpal has no refund API at all (refunds there are bank transfers
made by a person). ADR-0095 §6 blocked the admin refund action on this item: an admin route that
only the fake could serve would be untestable against reality.

P9-10's acceptance criterion is "refunds reconcile with provider and update subscription state";
its scope names a Refund model and step-up for high-value refunds, its security section
"permission + step-up + audit". The admin action (permission `payments.refund` — already in the
RBAC catalogue with step-up, for Owner / Super Admin / Billing Admin — reason, request key, audit)
needs a working provider refund and a ledger first. This part builds those; the admin route,
receipts / invoices and a refund reconciliation sweep are the next part.

## Decision

1. **Stripe refunds** (`@habit/payments`): `STRIPE_CAPABILITIES` gains `refund_partial` (which
   implies `refund_full`). `refund()` finds the payment intent behind our reference — a Checkout
   Session's `payment_intent`, or for a subscription invoice the paid entry of
   `GET /v1/invoice_payments?invoice=…&status=paid` — and sends `POST /v1/refunds` with
   `payment_intent`, the amount in cents (omitted = everything not yet refunded),
   `metadata.habit_refund_key` = our idempotency key, `expand[]=charge`, and Stripe's
   `Idempotency-Key: habit-refund:<key>`. Only Stripe's reason enum (`duplicate`, `fraudulent`,
   `requested_by_customer`) is ever sent; never free text. The answer maps Stripe's refund status
   (`requires_action` → `pending`, `canceled` → `failed`) and the charge after the refund
   (`refunded` / `partially_refunded`). Errors keep the existing mapping (`amount_too_large`,
   `charge_already_refunded` → `REFUND_EXCEEDS_CAPTURED`). The conformance kit's refund case now
   runs against Stripe (partial, over-refund refused, the rest refunded). Zarinpal is unchanged
   (no refund capability). No dependency, no new env var.
2. **Refund events.** A new normalised webhook kind `refund.updated` carries the refund (provider
   id, status `pending` / `succeeded` / `failed` / `canceled`, our key echoed back in metadata) and
   names the payment by its intent; Stripe's `refund.created`, `refund.updated`, `refund.failed`
   and the older `charge.refund.updated` map to it (an invoice payment's invoice is looked up like
   a full `charge.refunded`'s, so a subscription payment resolves through its aliases). Full
   `charge.refunded` keeps its P9-06 mapping; partial `charge.refunded` stays `ignored` (the
   refund events carry the same facts with the refund id). The owner's Stripe webhook endpoint
   must subscribe `refund.created`, `refund.updated` and `refund.failed` in addition to the
   ADR-0080 list. `refund.updated` maps to no lifecycle event by itself.
3. **Refund ledger** — migration `20270122090000_payment_refunds`, additive: `payment_refunds`
   (payment FK and user FK, both `ON DELETE CASCADE`; provider; the provider refund id, unique per
   provider and set once; amount in integer minor units > 0 in the payment's currency; status
   `requested` → `pending` → `succeeded` | `failed` | `canceled`, plus `succeeded` → `failed` for
   a refund the bank later rejects; reason code; origin `api` (we asked) or `provider` (made at the
   provider, learnt by webhook); `requested_by` as an actor string `admin:<id>` / `system:<name>`
   — **not a foreign key**, customer tables never reference admin tables; unique idempotency key;
   failure code; `settledAt`, `createdAt`, `updatedAt`). A trigger (`payment_refunds_guard`)
   enforces, under a row lock on the payment, that refunds holding money (`requested`, `pending`,
   `succeeded`) never exceed the payment, that currency and user equal the payment's, that money
   columns, origin, requester and key never change, and that statuses move forward only. Exported
   in the `billing` section as `paymentRefunds` (no idempotency key, no requester); cascades with
   the account. `payment_webhook_events` gains `refund_ref`, `refund_status`, `refund_key` and the
   kind `refund.updated` in its CHECK.
4. **`PaymentRefundService.requestRefund`** (server-side; **no route in this part**): input payment
   id, amount (integer minor units, optional = all still refundable), reason code, a UUID
   `requestKey`, and `requestedBy`. (a) In one transaction with the payment locked: a request key
   already used answers its first refund (`replayed`), or is refused if reused for another payment
   or amount; the payment must be `succeeded` / `partially_refunded`; its provider must declare
   `refund_full` (and `refund_partial` unless the whole payment is refunded); the amount must be
   ≤ payment − max(held refunds, recorded refunded amount). A `requested` row is written — the
   amount is held before any provider call. (b) The provider is called outside the transaction
   with `refund:<requestKey>` as its idempotency key. (c) The provider's refund id is recorded and
   the row moves to `pending`. **The synchronous answer is never the final state.** A definitive
   provider refusal (over-refund, invalid request, unknown payment, capability, key reuse) marks
   the row `failed` and releases the hold; an outage or an unreadable answer leaves it `requested`
   (still held) and the caller retries with the same request key, which re-sends the same provider
   key. Refusals are typed (`RefundRefused` with a reason code; `RefundProviderUnavailable`).
5. **Settlement by signed webhook only** (`PaymentWebhookService`, same transaction as the event):
   the refund row is found by provider id or by our key (the webhook may arrive before the API has
   recorded the id), or created with origin `provider`; its status moves forward only; a
   mismatched amount, a key that names another provider refund, or a provider refund that would
   push the held total past the payment (the trigger) is dead-lettered for a person; a refund of a
   payment not settled yet, or of an unknown payment, is retried. Then the payment: refunded amount
   = what succeeded, never lowered by an older partial view; status forward to
   `partially_refunded` / `refunded`. A succeeded refund that later fails lowers the refunded
   amount, leaves the payment status where it is and marks the event `refund_reversed` for a
   person.
6. **Entitlement effects follow the roadmap and nothing more.** When the webhooks show the whole
   payment refunded, the existing lifecycle `refund` applies (ADR-0076: `refunded`, plan
   withdrawn) with the event key a full `charge.refunded` on the same payment intent uses
   (`pay:stripe:<pi>:payment.refunded`), and the payment's status changes to `refunded` only once,
   so the plan is withdrawn once whichever event comes first. A partial refund changes no
   subscription state (ADR-0076 / ADR-0077 §10: a money event). A requested or pending refund
   changes nothing. The coupon place stays redeemed on refund (decision #71 (6), interim).
7. **Zarinpal**: refused (`provider_not_supported`). Recording a manual "refunded outside the
   gateway" mark is decision #85 (1) and is not built.

## Consequences

- Stripe refunds — ours and the Dashboard's, full and partial — are recorded per refund and
  reconcile the payment's refunded amount and status from Stripe's signed events; the
  subscription state follows on a full refund as before. Over-refunding is impossible in the
  service and in the database, also for parallel requests (integration-tested with 8 parallel
  requests).
- Nothing customer-visible changes yet: the billing page already shows a payment's refunded
  amount; no route, no admin console change, no OpenAPI change, no new job (still 14), no env var,
  no dependency, no payment activation, no gateway configuration change.
- The Stripe endpoint configuration list grows by three refund event types (operations, at
  activation time).
- **Left for part 2** (#86 stays open; #94 part 3): the admin refund action (`payments.refund`,
  step-up, reason, request key, audit in the same transaction, amount ≤ remaining refundable;
  a per-admin or high-value limit only if the owner sets one — #85 (1) / #76 (1)), admin refund
  history views, a reconciliation sweep for refunds stuck in `requested` / `pending` (a provider
  refund lookup on the adapter; Stripe forgets idempotency keys after 24 h, so a stuck `requested`
  row must be resolved by lookup, not re-sent, after that — built: ADR-0103), receipts / invoices,
  and the customer refund history in the billing page.

## Alternatives considered

- **Take the final state from the synchronous refund answer** — simpler, but a second source of
  truth beside webhooks, and Stripe refunds can still fail later. Rejected: the answer only records
  the id; webhooks settle.
- **Use partial `charge.refunded` (cumulative `amount_refunded`) instead of refund events** — no
  refund id, so Dashboard and API refunds could not be told apart or failed individually.
  Rejected; full `charge.refunded` keeps working as a second, idempotent path.
- **Admin route in this part** — the item is large; the ledger, adapter and settlement had to be
  right first, and the per-admin / high-value limit is an open owner question. Deferred to part 2.
- **Auto-revoke on any refund** — would change entitlements beyond ADR-0076 (which withdraws the
  plan only for `refunded`, i.e. a full refund). Rejected.
