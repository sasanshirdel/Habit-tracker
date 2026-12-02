-- P6-05 (ADR-0059): experiments — a hypothesis, a change, one registry metric about one subject,
-- a window of 7/14/21/28 days with the same number of days before it as baseline, a success rule,
-- and the stored evaluation. Additive only: one new table; no existing data is touched.
-- Rollback before real data depends on it: drop the table experiments.

-- CreateTable
CREATE TABLE "experiments" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "recommendation_id" UUID,
    "status" TEXT NOT NULL DEFAULT 'planned',
    "hypothesis" TEXT NOT NULL,
    "change" TEXT NOT NULL,
    "metric_id" TEXT NOT NULL,
    "subject_kind" TEXT NOT NULL,
    "subject_id" UUID,
    "weekday" INTEGER,
    "rule_kind" TEXT NOT NULL,
    "rule_value" DOUBLE PRECISION NOT NULL,
    "baseline_start" DATE NOT NULL,
    "baseline_end" DATE NOT NULL,
    "start_date" DATE NOT NULL,
    "duration_days" INTEGER NOT NULL,
    "end_date" DATE NOT NULL,
    "baseline_value" DOUBLE PRECISION,
    "baseline_samples" INTEGER,
    "result_value" DOUBLE PRECISION,
    "result_samples" INTEGER,
    "target_value" DOUBLE PRECISION,
    "delta" DOUBLE PRECISION,
    "outcome" TEXT,
    "evaluation" JSONB,
    "rules_version" INTEGER,
    "conclusion" TEXT,
    "started_at" TIMESTAMPTZ(3),
    "evaluated_at" TIMESTAMPTZ(3),
    "cancelled_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "experiments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "experiments_status_check" CHECK ("status" IN ('planned', 'running', 'completed', 'cancelled')),
    CONSTRAINT "experiments_texts_check" CHECK (char_length("hypothesis") BETWEEN 1 AND 500 AND char_length("change") BETWEEN 1 AND 500 AND ("conclusion" IS NULL OR char_length("conclusion") BETWEEN 1 AND 1000)),
    -- Each metric with its subject: one habit (a weekday only for weekday completion) or a family.
    CONSTRAINT "experiments_subject_check" CHECK (
        ("metric_id" = 'habits.completion_rate' AND "weekday" IS NULL AND (("subject_kind" = 'habit' AND "subject_id" IS NOT NULL) OR ("subject_kind" = 'habits' AND "subject_id" IS NULL)))
        OR ("metric_id" = 'habits.weekday_completion' AND "subject_kind" = 'habit' AND "subject_id" IS NOT NULL AND "weekday" BETWEEN 1 AND 7)
        OR ("metric_id" = 'tasks.on_time_rate' AND "subject_kind" = 'tasks' AND "subject_id" IS NULL AND "weekday" IS NULL)
        OR ("metric_id" = 'focus.time' AND "subject_kind" = 'focus' AND "subject_id" IS NULL AND "weekday" IS NULL)
    ),
    CONSTRAINT "experiments_rule_check" CHECK ("rule_kind" IN ('at_least', 'improve_by') AND "rule_value" >= 0 AND ("rule_kind" = 'at_least' OR "rule_value" > 0)),
    -- The windows follow from the start and the duration (baseline = the days just before).
    CONSTRAINT "experiments_window_check" CHECK (
        "duration_days" IN (7, 14, 21, 28)
        AND "end_date" = "start_date" + ("duration_days" - 1)
        AND "baseline_end" = "start_date" - 1
        AND "baseline_start" = "start_date" - "duration_days"
    ),
    CONSTRAINT "experiments_outcome_check" CHECK ("outcome" IS NULL OR "outcome" IN ('helped', 'no_change', 'unclear')),
    -- Completed ⇔ evaluated (outcome, time stamp, rules version, evaluation); cancelled ⇔ stamp.
    CONSTRAINT "experiments_state_check" CHECK (
        (("status" = 'completed') = (COALESCE("outcome" IS NOT NULL AND "evaluated_at" IS NOT NULL AND "rules_version" IS NOT NULL AND "evaluation" IS NOT NULL, FALSE)))
        AND (("status" = 'cancelled') = ("cancelled_at" IS NOT NULL))
        AND ("status" <> 'running' OR "started_at" IS NOT NULL)
    ),
    CONSTRAINT "experiments_version_check" CHECK ("version" >= 1 AND ("rules_version" IS NULL OR "rules_version" >= 1))
);

-- CreateIndex: the list, newest first.
CREATE INDEX "experiments_user_id_created_at_id_idx" ON "experiments"("user_id", "created_at" DESC, "id" DESC);

-- CreateIndex: the nightly job finds users with planned or running experiments.
CREATE INDEX "experiments_status_user_id_idx" ON "experiments"("status", "user_id");

-- CreateIndex: the recommendation an experiment was started from.
CREATE INDEX "experiments_recommendation_id_idx" ON "experiments"("recommendation_id");

-- CreateIndex: at most one experiment that is not cancelled per recommendation (SQL only —
-- Prisma cannot declare a partial index).
CREATE UNIQUE INDEX "experiments_one_per_recommendation" ON "experiments"("recommendation_id") WHERE "status" <> 'cancelled' AND "recommendation_id" IS NOT NULL;

-- AddForeignKey
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "experiments" ADD CONSTRAINT "experiments_recommendation_id_fkey" FOREIGN KEY ("recommendation_id") REFERENCES "recommendations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
