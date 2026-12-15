-- P9-10 part 2, piece C (#86, ADR-0103): the stuck-refund sweep (`billing.refunds-reconcile`).
--
-- `payment_refunds` gains three nullable columns, written only by the sweep:
-- - `reconcile_checked_at`: when the sweep last looked the refund up at the provider (rows are
--   taken oldest-checked first, so a capped batch rotates through every open refund);
-- - `review_required_at` / `review_reason`: the sweep could not settle the refund safely (not
--   found at the provider after 24 h without certainty that it was never created, a refund at
--   the provider that disagrees with ours, a dead-lettered settlement, a lookup that keeps
--   failing). The amount stays held, the sweep stops looking at the row, a person decides
--   (ROADMAP decision #93). Never re-sent.
-- No existing column, constraint or trigger changes; the `payment_refunds_guard` trigger already
-- allows these columns to change.
--
-- Additive only. Rollback before real data depends on it: drop the index, the two CHECKs and the
-- three columns.

ALTER TABLE "payment_refunds"
    ADD COLUMN "reconcile_checked_at" TIMESTAMPTZ(3),
    ADD COLUMN "review_required_at" TIMESTAMPTZ(3),
    ADD COLUMN "review_reason" TEXT,
    ADD CONSTRAINT "payment_refunds_review_reason_check"
        CHECK ("review_reason" IS NULL OR "review_reason" ~ '^[a-z0-9_]{1,64}$'),
    ADD CONSTRAINT "payment_refunds_review_check"
        CHECK (("review_required_at" IS NULL) = ("review_reason" IS NULL));

-- Refunds flagged for a person (operations views and the sweep's skip).
CREATE INDEX "payment_refunds_review_idx" ON "payment_refunds"("review_required_at")
    WHERE "review_required_at" IS NOT NULL;
