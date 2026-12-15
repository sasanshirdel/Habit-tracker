-- P9-10 part 1 (#86, ADR-0101): refunds through the provider layer (Stripe full / partial).
--
-- `payment_refunds`: one row per refund of a `payments` row — requested by us (`origin = 'api'`,
-- written before the provider is called, so the amount is held while the call is in flight) or
-- made outside our API and learnt from a provider webhook (`origin = 'provider'`, e.g. the Stripe
-- Dashboard). Integer minor units in the payment's currency. Status: `requested` (not yet
-- accepted by the provider) → `pending` → `succeeded` | `failed` | `canceled`; a `succeeded`
-- refund may still turn `failed` at the bank. Final states come from signed webhooks only.
-- `requested_by` is an actor string (`admin:<id>` / `system:<name>`), never a foreign key to
-- admin tables (customer tables do not reference admin tables). Direct user FK and payment FK,
-- ON DELETE CASCADE; exported in the `billing` section (without the idempotency key).
--
-- Database guards (a bug in the service cannot over-refund or rewrite money history):
-- - the refunds of a payment that hold money (`requested`, `pending`, `succeeded`) never add up
--   to more than the payment, checked under a row lock on the payment;
-- - the currency equals the payment's;
-- - payment, user, provider, amount, currency, origin, requester and idempotency key never change;
--   the provider refund id is set once; statuses move forward only.
--
-- `payment_webhook_events` gains the kind `refund.updated` and three nullable context columns
-- (the provider refund id, its status, our refund key echoed back in metadata).
--
-- Additive only. Rollback before real data depends on it: DROP TABLE "payment_refunds"; DROP
-- FUNCTION "payment_refunds_guard"(); drop the three columns; restore the previous kind CHECK.

CREATE TABLE "payment_refunds" (
    "id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "provider_refund_ref" TEXT,
    "amount_minor" BIGINT NOT NULL,
    "currency" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'requested',
    "reason" TEXT,
    "origin" TEXT NOT NULL,
    "requested_by" TEXT,
    "idempotency_key" TEXT NOT NULL,
    "failure_code" TEXT,
    "settled_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "payment_refunds_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payment_refunds_provider_check" CHECK ("provider" ~ '^[a-z][a-z0-9_-]{0,31}$'),
    CONSTRAINT "payment_refunds_provider_refund_ref_check"
        CHECK ("provider_refund_ref" IS NULL OR (char_length("provider_refund_ref") BETWEEN 1 AND 256
               AND "provider_refund_ref" ~ '^[A-Za-z0-9._:-]+$')),
    CONSTRAINT "payment_refunds_amount_check" CHECK ("amount_minor" > 0),
    CONSTRAINT "payment_refunds_currency_check" CHECK ("currency" IN ('IRR', 'USD')),
    CONSTRAINT "payment_refunds_status_check" CHECK ("status" IN (
        'requested', 'pending', 'succeeded', 'failed', 'canceled'
    )),
    CONSTRAINT "payment_refunds_reason_check" CHECK ("reason" IS NULL OR "reason" IN (
        'requested_by_customer', 'duplicate', 'fraudulent', 'other'
    )),
    CONSTRAINT "payment_refunds_origin_check" CHECK ("origin" IN ('api', 'provider')),
    CONSTRAINT "payment_refunds_requested_by_check"
        CHECK ("requested_by" IS NULL OR "requested_by" ~ '^(admin|system):[A-Za-z0-9._-]{1,80}$'),
    CONSTRAINT "payment_refunds_origin_requester_check"
        CHECK (("origin" = 'api') = ("requested_by" IS NOT NULL)),
    CONSTRAINT "payment_refunds_idempotency_key_check"
        CHECK ("idempotency_key" ~ '^[A-Za-z0-9._:-]{8,128}$'),
    CONSTRAINT "payment_refunds_failure_code_check"
        CHECK ("failure_code" IS NULL OR "failure_code" ~ '^[a-z0-9_]{1,64}$')
);

CREATE UNIQUE INDEX "payment_refunds_idempotency_key_key" ON "payment_refunds"("idempotency_key");
CREATE UNIQUE INDEX "payment_refunds_provider_provider_refund_ref_key"
    ON "payment_refunds"("provider", "provider_refund_ref");
CREATE INDEX "payment_refunds_payment_id_idx" ON "payment_refunds"("payment_id");
CREATE INDEX "payment_refunds_user_id_created_at_idx" ON "payment_refunds"("user_id", "created_at");
-- Refunds not settled yet (what a later reconciliation and the operations views look for).
CREATE INDEX "payment_refunds_open_idx" ON "payment_refunds"("created_at")
    WHERE "status" IN ('requested', 'pending');

ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_payment_id_fkey"
    FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payment_refunds" ADD CONSTRAINT "payment_refunds_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE FUNCTION "payment_refunds_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    paid BIGINT;
    paid_currency TEXT;
    paid_user UUID;
    held BIGINT;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW."payment_id" <> OLD."payment_id" OR NEW."user_id" <> OLD."user_id"
           OR NEW."provider" <> OLD."provider" OR NEW."amount_minor" <> OLD."amount_minor"
           OR NEW."currency" <> OLD."currency" OR NEW."origin" <> OLD."origin"
           OR NEW."requested_by" IS DISTINCT FROM OLD."requested_by"
           OR NEW."idempotency_key" <> OLD."idempotency_key"
           OR NEW."created_at" <> OLD."created_at"
           OR (OLD."provider_refund_ref" IS NOT NULL
               AND NEW."provider_refund_ref" IS DISTINCT FROM OLD."provider_refund_ref") THEN
            RAISE EXCEPTION 'payment_refunds_immutable: a money column of a refund changed'
                USING ERRCODE = '23514', CONSTRAINT = 'payment_refunds_immutable';
        END IF;
        IF NEW."status" <> OLD."status" AND NOT (
            (OLD."status" = 'requested' AND NEW."status" IN ('pending', 'succeeded', 'failed', 'canceled'))
            OR (OLD."status" = 'pending' AND NEW."status" IN ('succeeded', 'failed', 'canceled'))
            OR (OLD."status" = 'succeeded' AND NEW."status" = 'failed')
        ) THEN
            RAISE EXCEPTION 'payment_refunds_status_forward: a refund status may only move forward'
                USING ERRCODE = '23514', CONSTRAINT = 'payment_refunds_status_forward';
        END IF;
    END IF;
    -- Lock the payment: concurrent refunds of one payment are checked one after the other.
    SELECT "amount_minor", "currency", "user_id" INTO paid, paid_currency, paid_user
    FROM "payments" WHERE "id" = NEW."payment_id" FOR UPDATE;
    IF NEW."currency" <> paid_currency OR NEW."user_id" <> paid_user THEN
        RAISE EXCEPTION 'payment_refunds_matches_payment: currency or user differs from the payment'
            USING ERRCODE = '23514', CONSTRAINT = 'payment_refunds_matches_payment';
    END IF;
    IF NEW."status" IN ('requested', 'pending', 'succeeded') THEN
        SELECT COALESCE(SUM("amount_minor"), 0) INTO held FROM "payment_refunds"
        WHERE "payment_id" = NEW."payment_id" AND "id" <> NEW."id"
          AND "status" IN ('requested', 'pending', 'succeeded');
        IF held + NEW."amount_minor" > paid THEN
            RAISE EXCEPTION 'payment_refunds_within_payment: refunds exceed the payment'
                USING ERRCODE = '23514', CONSTRAINT = 'payment_refunds_within_payment';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER "payment_refunds_guard"
    BEFORE INSERT OR UPDATE ON "payment_refunds"
    FOR EACH ROW EXECUTE FUNCTION "payment_refunds_guard"();

ALTER TABLE "payment_webhook_events"
    ADD COLUMN "refund_ref" TEXT,
    ADD COLUMN "refund_status" TEXT,
    ADD COLUMN "refund_key" TEXT,
    ADD CONSTRAINT "payment_webhook_events_refund_ref_check"
        CHECK ("refund_ref" IS NULL OR (char_length("refund_ref") BETWEEN 1 AND 256
               AND "refund_ref" ~ '^[A-Za-z0-9._:-]+$')),
    ADD CONSTRAINT "payment_webhook_events_refund_status_check"
        CHECK ("refund_status" IS NULL OR "refund_status" IN ('pending', 'succeeded', 'failed', 'canceled')),
    ADD CONSTRAINT "payment_webhook_events_refund_key_check"
        CHECK ("refund_key" IS NULL OR char_length("refund_key") BETWEEN 8 AND 128);

ALTER TABLE "payment_webhook_events" DROP CONSTRAINT "payment_webhook_events_kind_check";
ALTER TABLE "payment_webhook_events" ADD CONSTRAINT "payment_webhook_events_kind_check" CHECK ("kind" IN (
    'payment.succeeded', 'payment.declined', 'payment.pending', 'payment.canceled',
    'payment.refunded', 'subscription.renewed', 'subscription.renewal_failed',
    'subscription.canceled', 'subscription.resumed', 'subscription.ended', 'event.ignored',
    'refund.updated'
));
