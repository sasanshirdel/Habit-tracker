-- P6-06 (ADR-0060): generated weekly and monthly reviews — a rule-based review of one closed
-- period (achievements, consistency, challenges, goal progress, next actions) stored as ids and
-- numbers. Separate from the P4-09 `reviews` table, which is untouched. Additive only: one new
-- table; no existing data is touched.
-- Rollback before real data depends on it: drop the table generated_reviews.

-- CreateTable
CREATE TABLE "generated_reviews" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "time_zone" TEXT NOT NULL,
    "week_start" "week_start" NOT NULL,
    "calendar" "calendar_system" NOT NULL,
    "rules_version" INTEGER NOT NULL,
    "payload" JSONB NOT NULL,
    "generated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "generated_reviews_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "generated_reviews_kind_check" CHECK ("kind" IN ('weekly', 'monthly')),
    CONSTRAINT "generated_reviews_status_check" CHECK ("status" IN ('generated', 'empty')),
    -- A week is 7 days; a Gregorian or Solar Hijri month is 28–31 days.
    CONSTRAINT "generated_reviews_period_check" CHECK (
        ("kind" = 'weekly' AND "period_end" = "period_start" + 6)
        OR ("kind" = 'monthly' AND "period_end" - "period_start" BETWEEN 27 AND 30)
    ),
    CONSTRAINT "generated_reviews_rules_version_check" CHECK ("rules_version" >= 1),
    CONSTRAINT "generated_reviews_time_zone_check" CHECK (char_length("time_zone") BETWEEN 1 AND 64)
);

-- CreateIndex: one review per user, kind and period (the job's upsert key).
CREATE UNIQUE INDEX "generated_reviews_user_id_kind_period_start_key" ON "generated_reviews"("user_id", "kind", "period_start");

-- AddForeignKey: deleted with the account.
ALTER TABLE "generated_reviews" ADD CONSTRAINT "generated_reviews_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
