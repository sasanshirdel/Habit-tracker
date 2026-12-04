-- P8-07 (ADR-0073): reminders. Habits get up to three reminder times (minutes after local midnight in
-- the profile time zone); notification settings get the time of day for date-only reminders (goal
-- deadlines, the inactivity nudge) and the opt-in inactivity nudge. Partial indexes keep the
-- five-minute reminder scan to the rows that can fire (SQL only: Prisma cannot declare them).
-- Additive only: new columns with defaults and new indexes; no existing data is changed.
-- Rollback before real data depends on it: drop the indexes and the columns.

-- AlterTable
ALTER TABLE "habits" ADD COLUMN "reminder_minutes" SMALLINT[] NOT NULL DEFAULT ARRAY[]::SMALLINT[],
    ADD CONSTRAINT "habits_reminder_minutes_check" CHECK (
        cardinality("reminder_minutes") <= 3
        AND array_position("reminder_minutes", NULL) IS NULL
        AND 0 <= ALL ("reminder_minutes")
        AND 1439 >= ALL ("reminder_minutes")
    );

-- AlterTable
ALTER TABLE "notification_settings" ADD COLUMN "reminder_minute" SMALLINT NOT NULL DEFAULT 540,
    ADD COLUMN "inactivity_enabled" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "inactivity_days" SMALLINT NOT NULL DEFAULT 3,
    ADD CONSTRAINT "notification_settings_reminder_minute_check" CHECK ("reminder_minute" BETWEEN 0 AND 1439),
    ADD CONSTRAINT "notification_settings_inactivity_days_check" CHECK ("inactivity_days" BETWEEN 2 AND 14);

-- CreateIndex
CREATE INDEX "goals_target_date_idx" ON "goals"("target_date");

-- CreateIndex (partial, SQL only): habits that have reminder times and are active.
CREATE INDEX "habits_reminder_scan_idx" ON "habits"("id")
    WHERE cardinality("reminder_minutes") > 0 AND "archived_at" IS NULL AND "deleted_at" IS NULL;

-- CreateIndex (partial, SQL only): open tasks that have reminder definitions.
CREATE INDEX "tasks_reminder_scan_idx" ON "tasks"("id")
    WHERE "reminders" <> '[]'::jsonb AND "archived_at" IS NULL AND "deleted_at" IS NULL
      AND "status" IN ('todo', 'in_progress');

-- CreateIndex (partial, SQL only): users who opted in to the inactivity nudge.
CREATE INDEX "notification_settings_inactivity_idx" ON "notification_settings"("user_id")
    WHERE "inactivity_enabled";
