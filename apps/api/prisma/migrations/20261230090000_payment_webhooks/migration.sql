-- P9-07 (#83, ADR-0078): webhook verification, idempotency and reconciliation — provider-agnostic,
-- exercised only by the in-memory fake (no real provider is wired; Zarinpal and Stripe come next).
--
-- `payments`: one row per checkout we start (resolves ROADMAP #67 item 5 — the minimal table the
-- reconciliation needs: webhooks carry only the provider reference, and Zarinpal-style redirect
-- payments that never come back must be re-verified). Direct user FK, ON DELETE CASCADE,
-- exported in the `billing` section. No card data, no raw provider payload.
--
-- `payment_webhook_events`: the dedupe / processing ledger of verified webhooks, unique per
-- (provider, provider_event_id). Minimal normalised fields plus a SHA-256 of the raw body — never
-- the body itself. `user_id` is nullable (an event may not map to a user) with ON DELETE CASCADE;
-- not exported (processing metadata of rows already exported via `payments`); purged 90 days
-- after it reaches a terminal state by `billing.payments-reconcile`.
--
-- Rollback before real data depends on it: DROP TABLE "payment_webhook_events", "payments".

CREATE TABLE "payments" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_ref" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "plan_key" TEXT,
    "amount_minor" BIGINT NOT NULL,
    "currency" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "refunded_minor" BIGINT NOT NULL DEFAULT 0,
    "idempotency_key" TEXT NOT NULL,
    "period_ends_at" TIMESTAMPTZ(3),
    "failure_code" TEXT,
    "check_attempts" INTEGER NOT NULL DEFAULT 0,
    "next_check_at" TIMESTAMPTZ(3),
    "settled_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "payments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payments_provider_check" CHECK ("provider" ~ '^[a-z][a-z0-9_-]{0,31}$'),
    CONSTRAINT "payments_provider_ref_check" CHECK (char_length("provider_ref") BETWEEN 1 AND 256),
    CONSTRAINT "payments_purpose_check" CHECK ("purpose" IN ('initial', 'renewal', 'recovery')),
    CONSTRAINT "payments_currency_check" CHECK ("currency" IN ('IRR', 'USD')),
    CONSTRAINT "payments_amount_check" CHECK ("amount_minor" >= 0),
    CONSTRAINT "payments_refunded_check" CHECK ("refunded_minor" BETWEEN 0 AND "amount_minor"),
    CONSTRAINT "payments_status_check" CHECK ("status" IN (
        'pending', 'succeeded', 'declined', 'canceled', 'refunded', 'partially_refunded'
    )),
    CONSTRAINT "payments_idempotency_key_check" CHECK (char_length("idempotency_key") BETWEEN 8 AND 128),
    CONSTRAINT "payments_failure_code_check" CHECK ("failure_code" IS NULL OR char_length("failure_code") <= 64),
    CONSTRAINT "payments_check_attempts_check" CHECK ("check_attempts" >= 0)
);

CREATE UNIQUE INDEX "payments_provider_provider_ref_key" ON "payments"("provider", "provider_ref");
CREATE UNIQUE INDEX "payments_idempotency_key_key" ON "payments"("idempotency_key");
CREATE INDEX "payments_user_id_created_at_idx" ON "payments"("user_id", "created_at");
-- What the reconciliation looks for: pending payments due for a server-side status check.
CREATE INDEX "payments_reconcile_due_idx" ON "payments"("next_check_at") WHERE "status" = 'pending';

ALTER TABLE "payments" ADD CONSTRAINT "payments_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "payment_webhook_events" (
    "id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_event_id" TEXT NOT NULL,
    "user_id" UUID,
    "payment_id" UUID,
    "provider_ref" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "amount_minor" BIGINT,
    "currency" TEXT,
    "payload_sha256" CHAR(64) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'received',
    "error_code" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3),
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "payment_webhook_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payment_webhook_events_provider_check" CHECK ("provider" ~ '^[a-z][a-z0-9_-]{0,31}$'),
    CONSTRAINT "payment_webhook_events_event_id_check" CHECK (char_length("provider_event_id") BETWEEN 1 AND 255),
    CONSTRAINT "payment_webhook_events_ref_check" CHECK (char_length("provider_ref") BETWEEN 1 AND 256),
    CONSTRAINT "payment_webhook_events_kind_check" CHECK ("kind" IN (
        'payment.succeeded', 'payment.declined', 'payment.pending', 'payment.canceled',
        'payment.refunded', 'subscription.renewed', 'subscription.renewal_failed',
        'subscription.canceled'
    )),
    CONSTRAINT "payment_webhook_events_purpose_check" CHECK ("purpose" IN ('initial', 'renewal', 'recovery')),
    CONSTRAINT "payment_webhook_events_currency_check" CHECK ("currency" IS NULL OR "currency" IN ('IRR', 'USD')),
    CONSTRAINT "payment_webhook_events_hash_check" CHECK ("payload_sha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "payment_webhook_events_status_check" CHECK ("status" IN (
        'received', 'processed', 'ignored', 'failed', 'dead'
    )),
    CONSTRAINT "payment_webhook_events_error_code_check" CHECK ("error_code" IS NULL OR char_length("error_code") <= 64),
    CONSTRAINT "payment_webhook_events_attempts_check" CHECK ("attempts" >= 0)
);

-- Idempotency: one row per provider event; a duplicate delivery hits this and changes nothing.
CREATE UNIQUE INDEX "payment_webhook_events_provider_provider_event_id_key"
    ON "payment_webhook_events"("provider", "provider_event_id");
CREATE INDEX "payment_webhook_events_user_id_idx" ON "payment_webhook_events"("user_id");
CREATE INDEX "payment_webhook_events_payment_id_idx" ON "payment_webhook_events"("payment_id");
-- Retries due (received / failed), and the retention purge of terminal rows.
CREATE INDEX "payment_webhook_events_retry_due_idx" ON "payment_webhook_events"("next_attempt_at")
    WHERE "status" IN ('received', 'failed');
CREATE INDEX "payment_webhook_events_received_at_idx" ON "payment_webhook_events"("received_at");

ALTER TABLE "payment_webhook_events" ADD CONSTRAINT "payment_webhook_events_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payment_webhook_events" ADD CONSTRAINT "payment_webhook_events_payment_id_fkey"
    FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
