-- P10-06 part 2 (ADR-0090, docs/admin-dashboard-metrics.md): owner dashboard metrics.
--
-- 1. `payments.billing_interval` — the price interval a payment was bought for (`month`, `year`,
--    `lifetime`). MRR / ARR normalise a subscriber's latest paid amount by it; until now the
--    interval was only implied by the checkout request and could not be read back. Checkout sets
--    it from the requested price; a provider renewal copies it from the subscription's initial
--    payment. Rows written before this migration keep NULL (unknown): the dashboard counts them
--    as "interval unknown" and leaves them out of MRR / ARR instead of guessing (no backfill).
--
-- 2. Indexes for the aggregate reads over a UTC period (registrations, check-in activity, payment
--    outcomes, AI usage). Plain b-tree indexes on timestamps that only ever grow.
--
-- Additive only: one nullable column with a CHECK and four indexes; nothing that existed changes.
-- Rollback: DROP INDEX the four indexes; ALTER TABLE "payments" DROP COLUMN "billing_interval".

ALTER TABLE "payments" ADD COLUMN "billing_interval" TEXT;
ALTER TABLE "payments" ADD CONSTRAINT "payments_billing_interval_check"
  CHECK ("billing_interval" IS NULL OR "billing_interval" IN ('month', 'year', 'lifetime'));

CREATE INDEX "users_created_at_idx" ON "users"("created_at");
CREATE INDEX "habit_check_ins_created_at_idx" ON "habit_check_ins"("created_at");
CREATE INDEX "payments_created_at_idx" ON "payments"("created_at");
CREATE INDEX "ai_usage_events_created_at_idx" ON "ai_usage_events"("created_at");
