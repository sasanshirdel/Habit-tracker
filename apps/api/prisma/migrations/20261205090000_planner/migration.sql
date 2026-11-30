-- P4-07 (ADR-0045): the daily / weekly planner. Additive only: one enum and two new tables; no
-- existing data is touched.
-- Rollback before real data depends on it: drop both tables, then the enum.

-- CreateEnum
CREATE TYPE "planner_block_kind" AS ENUM ('task', 'focus', 'break', 'event');

-- CreateTable: one time block on a local date (the owner's profile time zone), in minutes since
-- local midnight. A block never crosses midnight (end <= 1440). Only task blocks link a task;
-- a purged task leaves the block in place, unlinked (ON DELETE SET NULL (task_id) below).
CREATE TABLE "planner_blocks" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "date" DATE NOT NULL,
    "start_minute" INTEGER NOT NULL,
    "end_minute" INTEGER NOT NULL,
    "kind" "planner_block_kind" NOT NULL DEFAULT 'task',
    "task_id" UUID,
    "title" TEXT NOT NULL,
    "notes" TEXT,
    "buffer_before_minutes" INTEGER NOT NULL DEFAULT 0,
    "buffer_after_minutes" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "planner_blocks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "planner_blocks_times_check" CHECK ("start_minute" >= 0 AND "start_minute" < 1440 AND "end_minute" > "start_minute" AND "end_minute" <= 1440),
    CONSTRAINT "planner_blocks_buffers_check" CHECK ("buffer_before_minutes" BETWEEN 0 AND 240 AND "buffer_after_minutes" BETWEEN 0 AND 240),
    CONSTRAINT "planner_blocks_task_kind_check" CHECK ("task_id" IS NULL OR "kind" = 'task'),
    CONSTRAINT "planner_blocks_title_check" CHECK (char_length("title") BETWEEN 1 AND 200),
    CONSTRAINT "planner_blocks_notes_check" CHECK ("notes" IS NULL OR char_length("notes") <= 2000),
    CONSTRAINT "planner_blocks_version_check" CHECK ("version" >= 1)
);

-- CreateTable: the owner's available hours per ISO weekday (1 = Monday). No row for any weekday =
-- the defaults (09:00-17:00 every day); once saved, all seven rows exist; both times NULL = off.
CREATE TABLE "planner_availability" (
    "user_id" UUID NOT NULL,
    "weekday" INTEGER NOT NULL,
    "start_minute" INTEGER,
    "end_minute" INTEGER,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "planner_availability_pkey" PRIMARY KEY ("user_id", "weekday"),
    CONSTRAINT "planner_availability_weekday_check" CHECK ("weekday" BETWEEN 1 AND 7),
    CONSTRAINT "planner_availability_times_check" CHECK (("start_minute" IS NULL AND "end_minute" IS NULL) OR ("start_minute" >= 0 AND "end_minute" > "start_minute" AND "end_minute" <= 1440))
);

-- CreateIndex
CREATE INDEX "planner_blocks_user_id_date_idx" ON "planner_blocks"("user_id", "date");

-- CreateIndex
CREATE INDEX "planner_blocks_task_id_user_id_idx" ON "planner_blocks"("task_id", "user_id");

-- AddForeignKey
ALTER TABLE "planner_blocks" ADD CONSTRAINT "planner_blocks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: the task must be one of the owner's (composite key); purging it unlinks the
-- block and keeps the owner column (SET NULL on task_id only, PostgreSQL 15+).
ALTER TABLE "planner_blocks" ADD CONSTRAINT "planner_blocks_task_id_user_id_fkey" FOREIGN KEY ("task_id", "user_id") REFERENCES "tasks"("id", "user_id") ON DELETE SET NULL ("task_id") ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "planner_availability" ADD CONSTRAINT "planner_availability_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
