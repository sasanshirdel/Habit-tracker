-- P10-08 part 1 (ADR-0092): admin on/off switches of payment gateways.
--
-- `payment_gateway_switches` — one row per payment provider an admin has switched (provider id →
-- enabled). A provider without a row is ON, so applying this migration changes nothing for
-- customers. A switch can only narrow what the environment configures: an OFF gateway refuses new
-- checkouts (503 `PAYMENT_UNAVAILABLE`) while return callbacks, signed webhooks and the
-- reconciliation keep settling payments already started; turning a switch ON never configures or
-- activates a provider (credentials stay in the secret store / environment and are never stored
-- here).
--
-- System data: no `user_id`, no foreign key, no credential, not exported.
--
-- Additive only: one new table; nothing that existed changes.
-- Rollback: DROP TABLE "payment_gateway_switches";

-- CreateTable
CREATE TABLE "payment_gateway_switches" (
    "provider" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_gateway_switches_pkey" PRIMARY KEY ("provider")
);

ALTER TABLE "payment_gateway_switches" ADD CONSTRAINT "payment_gateway_switches_provider_check"
    CHECK ("provider" ~ '^[a-z][a-z0-9_-]{0,31}$');
