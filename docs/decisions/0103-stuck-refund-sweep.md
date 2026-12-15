# ADR-0103: Stuck-refund sweep — provider lookup, settlement through the webhook path, review instead of re-sending

- **Status:** Accepted (P9-10 part 2, piece C). Threshold, the not-found rule and alerting are
  interim and reversible (ROADMAP decision #93).
- **Date:** 2026-12-16
- **Backlog:** P9-10 (#86) part 2. Builds on ADR-0101 (`payment_refunds`, `PaymentRefundService`,
  amount held before the provider call, settlement only by signed webhook, "Stripe forgets
  idempotency keys after 24 h, so a stuck `requested` row must be resolved by lookup, not
  re-sent"), ADR-0102 (admin refund action), ADR-0078 (webhook events, dead letters, payments
  reconciliation), ADR-0026 (recurring jobs).

## Context

A refund we request is held (`requested`) before Stripe is called, recorded `pending` with
Stripe's refund id when Stripe answers, and settled only by Stripe's signed `refund.*` webhooks.
Two things can leave it stuck, with its amount held forever:

1. the create call never answered (outage, timeout, answer lost) — the row stays `requested`
   without a provider id, although Stripe may or may not have created the refund;
2. Stripe took the refund but its webhook never arrived (endpoint down, event type not
   subscribed, delivery given up) — the row stays `pending`.

Re-sending is not a safe repair: within 24 h the same idempotency key would replay, but after
24 h Stripe has forgotten the key and a re-send can refund twice. The payments reconciliation
(ADR-0078) retries stored webhook events and re-checks pending _payments_; nothing looks at
refunds.

## Decision

1. **Provider lookup** (`@habit/payments`): the adapter interface gains a read-only
   `retrieveRefund({ providerRef, refundRef?, idempotencyKey })` (guarded by `refund_full`). Stripe:
   with a stored refund id `GET /v1/refunds/:id` (404 → not found, _not exhaustive_); without one,
   the payment intent behind our reference (as `refund()` resolves it) and
   `GET /v1/refunds?payment_intent=…&limit=100`, every page up to 5 (500 refunds), matched by
   `metadata.habit_refund_key`. The answer is either the refund (id, status, amount, our key) plus
   the payment intent it names, or "not found" with `exhaustive` (every refund of the payment read)
   and the payment's refunds that carry no key of ours (`unkeyed`). The fake adapter implements it;
   Zarinpal and `none` refuse. The Stripe test mock answers both lookups and can lose an answer
   after carrying the call out (`loseNextAnswer`); the conformance kit has a lookup case. No
   network in tests, no dependency, no env var.
2. **Job `billing.refunds-reconcile`** (system queue, schedule `billing.refunds-reconcile-15m`,
   `8-53/15 * * * *` UTC — minutes no other job uses), `RefundsReconcileService` in the billing
   module's worker part. Each run holds a transaction-scoped advisory lock
   (`pg_try_advisory_xact_lock(hashtextextended('billing.refunds-reconcile', 0))`); a second worker
   replica skips the run. It takes at most **50** refunds in `requested` / `pending` **older than 30
   minutes**, not flagged for review, of an enabled provider with refunds, oldest-checked first
   (`reconcile_checked_at`), within a 4-minute budget. Constants (`REFUND_RECONCILE_POLICY`), like
   the payments reconciliation's — no env var.
3. **Found → the webhook path.** The provider's answer is stored as a `refund.updated` row in
   `payment_webhook_events` (event id `habit-reconcile:<refund id>:<status>`, provider reference =
   the payment intent, as Stripe's events carry it) and applied by
   `PaymentWebhookService.process` — the same code a signed webhook runs: refund row locked, status
   forward only, payment refunded amount / status forward, coupon settle and the lifecycle `refund`
   with the event key a full `charge.refunded` uses (`pay:stripe:<pi>:payment.refunded`). Whichever
   arrives first — the real webhook or the sweep — applies; the other finds no forward move and is
   stored `ignored` (`stale_status`), so every effect happens exactly once (integration-tested with
   the webhook, `charge.refunded` and the sweep in parallel). The deterministic event id means a
   repeated run adds no rows; a failed processing is retried by the payments reconciliation like
   any webhook event. Before applying, a provider refund whose amount / currency differs from ours,
   or that carries another key of ours, is flagged for review instead.
4. **Not found.** Younger than **24 h**: left alone (counted `waiting`). Older:
   - a `requested` row with no provider id is marked `failed` (`failure_code =
reconcile_not_found`, hold released) **only when certain it was never created**: the lookup
     read every refund of the payment, none carries our key, and no refund made elsewhere (no key)
     has our amount without already being in our ledger;
   - anything else — the list was cut short, an unknown same-amount refund exists, Stripe no longer
     knows an id it gave us, a lookup that keeps failing with a non-retryable error — is **flagged
     for review**: additive migration `20270123090000_payment_refunds_reconcile` adds
     `review_required_at`, `review_reason` (code, CHECK; both set together) and
     `reconcile_checked_at` to `payment_refunds` (nullable, timestamps end in `At` in Prisma). A
     flagged row keeps its amount held and is not looked at again; a person decides (decision #93).
   - **Never re-sent.** The sweep has no code path to `refund()`.
5. **No re-send after 23 h by anyone.** `PaymentRefundService.requestRefund` re-sends a `requested`
   row's key only within `REFUND_RESEND_WINDOW_MS` (23 h, one hour short of Stripe's 24 h) of its
   creation; later the retry answers the stored row unchanged (`replayed`) and the sweep resolves
   it. This closes the race in which an admin retry after 24 h could create a second refund.
6. **Alerting: logs only** (as the payments reconciliation): one line of counts (`checked`,
   `settled`, `advanced`, `unchanged`, `waiting`, `released`, `review`, `errors`) per run, a
   `refund needs review` warning per flagged refund and `refund reconciliation needs attention`
   when anything was flagged or failed. No external alert, no admin view of the flag yet
   (decision #93 (3)).

## Alternatives considered

- **Re-send stuck `requested` refunds with the same key** — safe only inside Stripe's 24 h window
  and still racing a late answer. Rejected: lookup only.
- **Apply the lookup in its own code** (update the refund and payment directly) — a second
  settlement implementation that could drift from the webhook path and double-apply the lifecycle
  `refund`. Rejected: the answer goes through `PaymentWebhookService.process`.
- **Fail every refund not found after 24 h** — a refund created at Stripe but not listed (list cut
  short, metadata lost) would be "released" while the money left: over-refund risk. Rejected in
  favour of the certainty rule plus review.
- **Configurable threshold via env** — no other billing job takes its policy from env; constants
  in code, documented, changed by a reviewed PR.
- **Claim rows with `FOR UPDATE SKIP LOCKED` instead of an advisory lock** — would allow parallel
  runs; the volume does not need it and one lock is simpler to reason about.

## Consequences

- A refund whose answer or webhook was lost settles within ~45 minutes of the request once Stripe
  has settled it, with the same effects as the webhook; a refund that never reached Stripe is
  released after 24 h; anything doubtful is held and flagged rather than guessed.
- Worker jobs: 16 schedules (was 15). One additive migration (three nullable columns, two CHECKs,
  one partial index). No route, OpenAPI, UI, env var, dependency or error-code change. No payment
  provider activated; no gateway configuration change.
- `payment_webhook_events` may hold `habit-reconcile:` rows next to Stripe's `evt_` rows; they are
  shown by the admin webhook views like any event and purged by the same 90-day retention.
- **Left open:** an admin view / action for flagged refunds (and clearing a flag), external
  alerting, a refund that turns up at Stripe after it was released by this rule (it would be
  `stale_status`; a person compares), receipts / invoices, customer refund history.
