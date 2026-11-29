-- P4-05 (ADR-0044): recurring tasks and reminder definitions. Additive only: one new table, three
-- nullable/defaulted columns on tasks; no data is rewritten.
-- Rollback before real data depends on it: drop the tasks constraints, index and columns, then the
-- table.

-- CreateTable: one row per series of a recurring task. `rule` is the validated JSON rule
-- (@habit/shared-validation recurrenceRuleSchema); `latest_date` is the occurrence date of the
-- newest task of the series — only that task hands over to a next one, which makes generation
-- idempotent under retries and concurrent completions (the row is locked FOR UPDATE).
CREATE TABLE "task_recurrence_series" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "rule" JSONB NOT NULL,
    "anchor_date" DATE NOT NULL,
    "latest_date" DATE NOT NULL,
    "stopped_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "task_recurrence_series_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "task_recurrence_series_rule_check" CHECK (jsonb_typeof("rule") = 'object'),
    CONSTRAINT "task_recurrence_series_dates_check" CHECK ("latest_date" >= "anchor_date")
);

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN "recurrence_series_id" UUID,
ADD COLUMN "recurrence_date" DATE,
ADD COLUMN "reminders" JSONB NOT NULL DEFAULT '[]';

-- CreateIndex
CREATE INDEX "task_recurrence_series_user_id_idx" ON "task_recurrence_series"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "task_recurrence_series_id_user_id_key" ON "task_recurrence_series"("id", "user_id");

-- CreateIndex: one task per occurrence of a series (backstop of the latest_date rule).
CREATE UNIQUE INDEX "tasks_recurrence_series_id_recurrence_date_key" ON "tasks"("recurrence_series_id", "recurrence_date");

-- CreateIndex
CREATE INDEX "tasks_recurrence_series_id_user_id_idx" ON "tasks"("recurrence_series_id", "user_id");

-- AddForeignKey: the series is erased only with its owner (account deletion cascades both).
ALTER TABLE "task_recurrence_series" ADD CONSTRAINT "task_recurrence_series_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: the series must be one of the owner's (composite key). Series are never deleted
-- on their own, so NO ACTION; account deletion removes tasks and series in the same statement.
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_recurrence_series_id_user_id_fkey" FOREIGN KEY ("recurrence_series_id", "user_id") REFERENCES "task_recurrence_series"("id", "user_id") ON DELETE NO ACTION ON UPDATE NO ACTION;

-- A task in a series knows which occurrence it stands for, and only top-level tasks repeat.
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_recurrence_check" CHECK (("recurrence_series_id" IS NULL) = ("recurrence_date" IS NULL) AND ("recurrence_series_id" IS NULL OR "parent_id" IS NULL));

-- Reminder definitions: a JSON array of at most five (validated by the API; delivered in Phase 8).
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_reminders_check" CHECK (jsonb_typeof("reminders") = 'array' AND jsonb_array_length("reminders") <= 5);
