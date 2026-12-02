-- P6-04 (ADR-0058): recommendations — the lifecycle of an insight shown to the user, with a
-- snapshot of the insight, the user's feedback and one time stamp per state. Additive only: one
-- new table; no existing data is touched, no extension is added.
-- Rollback before real data depends on it: drop the table recommendations.

-- CreateTable
CREATE TABLE "recommendations" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "insight_id" TEXT NOT NULL,
    "insight_key" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "subject_kind" TEXT NOT NULL,
    "subject_id" UUID,
    "status" TEXT NOT NULL DEFAULT 'detected',
    "rules_version" INTEGER NOT NULL,
    "insight" JSONB NOT NULL,
    "feedback_reason" TEXT,
    "feedback_note" TEXT,
    "outcome" TEXT,
    "detected_at" TIMESTAMPTZ(3) NOT NULL,
    "presented_at" TIMESTAMPTZ(3),
    "accepted_at" TIMESTAMPTZ(3),
    "rejected_at" TIMESTAMPTZ(3),
    "experiment_started_at" TIMESTAMPTZ(3),
    "evaluated_at" TIMESTAMPTZ(3),
    "archived_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "recommendations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "recommendations_status_check" CHECK ("status" IN ('detected', 'presented', 'accepted', 'rejected', 'experimenting', 'evaluated', 'archived')),
    CONSTRAINT "recommendations_subject_check" CHECK (("subject_kind" = 'habit' AND "subject_id" IS NOT NULL) OR ("subject_kind" IN ('habits', 'tasks') AND "subject_id" IS NULL)),
    CONSTRAINT "recommendations_feedback_check" CHECK (("feedback_reason" IS NULL AND "feedback_note" IS NULL) OR ("feedback_reason" IN ('not_relevant', 'already_doing', 'too_hard', 'wrong_data', 'other') AND ("feedback_note" IS NULL OR char_length("feedback_note") BETWEEN 1 AND 500))),
    CONSTRAINT "recommendations_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('helped', 'no_change', 'unclear')),
    -- Each state requires the time stamp it sets (a row keeps the stamps of the states it passed).
    CONSTRAINT "recommendations_stamps_check" CHECK (
        ("status" <> 'presented' OR "presented_at" IS NOT NULL)
        AND ("status" <> 'accepted' OR "accepted_at" IS NOT NULL)
        AND ("status" <> 'rejected' OR ("rejected_at" IS NOT NULL AND "feedback_reason" IS NOT NULL))
        AND ("status" <> 'experimenting' OR "experiment_started_at" IS NOT NULL)
        AND ("status" <> 'evaluated' OR ("evaluated_at" IS NOT NULL AND "outcome" IS NOT NULL))
        AND ("status" <> 'archived' OR "archived_at" IS NOT NULL)
    ),
    CONSTRAINT "recommendations_key_check" CHECK (char_length("insight_key") BETWEEN 1 AND 200 AND char_length("insight_id") BETWEEN 1 AND 240),
    CONSTRAINT "recommendations_versions_check" CHECK ("version" >= 1 AND "rules_version" >= 1)
);

-- CreateIndex: the list, newest first.
CREATE INDEX "recommendations_user_id_created_at_id_idx" ON "recommendations"("user_id", "created_at" DESC, "id" DESC);

-- CreateIndex: the sync's lookups by key (cooldown).
CREATE INDEX "recommendations_user_id_insight_key_idx" ON "recommendations"("user_id", "insight_key");

-- CreateIndex: at most one open (not archived) recommendation per user and insight key (exact
-- under concurrency; SQL only — Prisma cannot declare a partial index).
CREATE UNIQUE INDEX "recommendations_one_open_key" ON "recommendations"("user_id", "insight_key") WHERE "status" <> 'archived';

-- AddForeignKey
ALTER TABLE "recommendations" ADD CONSTRAINT "recommendations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
