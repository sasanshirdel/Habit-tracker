-- P4-09 (ADR-0047): daily and weekly reviews. Additive only: two enums and one new table; no
-- existing data is touched.
-- Rollback before real data depends on it: drop the table, then both enums.

-- CreateEnum
CREATE TYPE "review_kind" AS ENUM ('daily', 'weekly');

-- CreateEnum
CREATE TYPE "review_status" AS ENUM ('draft', 'completed');

-- CreateTable: one review per user, kind and period. `period_start`/`period_end` are local dates
-- in the owner's profile time zone (a day, or the 7 days of a week from the week start). The
-- metrics snapshot is written once, when the review is completed, and never recomputed.
CREATE TABLE "reviews" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" "review_kind" NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "status" "review_status" NOT NULL DEFAULT 'draft',
    "completed_at" TIMESTAMPTZ(3),
    "metrics" JSONB,
    "went_well" TEXT,
    "went_badly" TEXT,
    "lessons" TEXT,
    "next_focus" TEXT,
    "rating" INTEGER,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "reviews_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "reviews_period_check" CHECK (("kind" = 'daily' AND "period_end" = "period_start") OR ("kind" = 'weekly' AND "period_end" = "period_start" + 6)),
    CONSTRAINT "reviews_status_check" CHECK (("status" = 'draft' AND "completed_at" IS NULL AND "metrics" IS NULL) OR ("status" = 'completed' AND "completed_at" IS NOT NULL AND "metrics" IS NOT NULL)),
    CONSTRAINT "reviews_answers_check" CHECK ((("went_well" IS NULL OR char_length("went_well") <= 2000) AND ("went_badly" IS NULL OR char_length("went_badly") <= 2000) AND ("lessons" IS NULL OR char_length("lessons") <= 2000) AND ("next_focus" IS NULL OR char_length("next_focus") <= 2000))),
    CONSTRAINT "reviews_rating_check" CHECK ("rating" IS NULL OR "rating" BETWEEN 1 AND 5),
    CONSTRAINT "reviews_version_check" CHECK ("version" >= 1)
);

-- CreateIndex: one review per user, kind and period start (a save is an upsert on this key).
CREATE UNIQUE INDEX "reviews_user_id_kind_period_start_key" ON "reviews"("user_id", "kind", "period_start");

-- CreateIndex: the history list (newest period first).
CREATE INDEX "reviews_user_id_period_start_idx" ON "reviews"("user_id", "period_start");

-- AddForeignKey
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
