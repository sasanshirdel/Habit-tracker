-- P5-01 (ADR-0049): focus sessions and the Pomodoro timer. Additive only: two enums and two new
-- tables; no existing data is touched.
-- Rollback before real data depends on it: drop both tables, then both enums.

-- CreateEnum
CREATE TYPE "focus_kind" AS ENUM ('focus', 'short_break', 'long_break');

-- CreateEnum
CREATE TYPE "focus_status" AS ENUM ('active', 'completed', 'abandoned');

-- CreateTable: the owner's timer settings, one row per user; no row = the defaults.
CREATE TABLE "focus_settings" (
    "user_id" UUID NOT NULL,
    "focus_minutes" INTEGER NOT NULL DEFAULT 25,
    "short_break_minutes" INTEGER NOT NULL DEFAULT 5,
    "long_break_minutes" INTEGER NOT NULL DEFAULT 15,
    "long_break_every" INTEGER NOT NULL DEFAULT 4,
    "daily_target_minutes" INTEGER NOT NULL DEFAULT 120,
    "auto_start_breaks" BOOLEAN NOT NULL DEFAULT true,
    "sound_enabled" BOOLEAN NOT NULL DEFAULT true,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "focus_settings_pkey" PRIMARY KEY ("user_id"),
    CONSTRAINT "focus_settings_bounds_check" CHECK ("focus_minutes" BETWEEN 5 AND 120 AND "short_break_minutes" BETWEEN 1 AND 60 AND "long_break_minutes" BETWEEN 1 AND 60 AND "long_break_every" BETWEEN 2 AND 12 AND "daily_target_minutes" BETWEEN 0 AND 960),
    CONSTRAINT "focus_settings_version_check" CHECK ("version" >= 1)
);

-- CreateTable: one row per timer segment (a focus block or a break). Timing is stored as server
-- timestamps: `started_at`, `paused_at` (open pause) and `paused_ms` (ended pauses); the counted
-- time is written once, when the segment ends, capped at the planned length.
CREATE TABLE "focus_sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" "focus_kind" NOT NULL DEFAULT 'focus',
    "status" "focus_status" NOT NULL DEFAULT 'active',
    "task_id" UUID,
    "goal_id" UUID,
    "started_at" TIMESTAMPTZ(3) NOT NULL,
    "paused_at" TIMESTAMPTZ(3),
    "paused_ms" INTEGER NOT NULL DEFAULT 0,
    "ended_at" TIMESTAMPTZ(3),
    "planned_minutes" INTEGER NOT NULL,
    "actual_seconds" INTEGER,
    "interruptions" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "focus_sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "focus_sessions_links_check" CHECK ("kind" = 'focus' OR ("task_id" IS NULL AND "goal_id" IS NULL)),
    CONSTRAINT "focus_sessions_status_check" CHECK (("status" = 'active' AND "ended_at" IS NULL AND "actual_seconds" IS NULL) OR ("status" <> 'active' AND "ended_at" IS NOT NULL AND "actual_seconds" IS NOT NULL AND "paused_at" IS NULL)),
    CONSTRAINT "focus_sessions_times_check" CHECK (("ended_at" IS NULL OR "ended_at" >= "started_at") AND ("paused_at" IS NULL OR "paused_at" >= "started_at")),
    CONSTRAINT "focus_sessions_amounts_check" CHECK ("planned_minutes" BETWEEN 1 AND 240 AND "paused_ms" >= 0 AND "interruptions" >= 0 AND ("actual_seconds" IS NULL OR "actual_seconds" BETWEEN 0 AND "planned_minutes" * 60)),
    CONSTRAINT "focus_sessions_note_check" CHECK ("note" IS NULL OR char_length("note") <= 500),
    CONSTRAINT "focus_sessions_version_check" CHECK ("version" >= 1)
);

-- CreateIndex: at most one active segment per user (exact under concurrency).
CREATE UNIQUE INDEX "focus_sessions_one_active_key" ON "focus_sessions"("user_id") WHERE "status" = 'active';

-- CreateIndex: history and today's totals (by start).
CREATE INDEX "focus_sessions_user_id_started_at_idx" ON "focus_sessions"("user_id", "started_at");

-- CreateIndex: the composite foreign keys below.
CREATE INDEX "focus_sessions_task_id_user_id_idx" ON "focus_sessions"("task_id", "user_id");
CREATE INDEX "focus_sessions_goal_id_user_id_idx" ON "focus_sessions"("goal_id", "user_id");

-- AddForeignKey
ALTER TABLE "focus_settings" ADD CONSTRAINT "focus_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "focus_sessions" ADD CONSTRAINT "focus_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: the owner's task / goal only (cross-user links are impossible); a purged task or
-- goal leaves the session in history, unlinked (SET NULL on the link column only, PostgreSQL 15+).
ALTER TABLE "focus_sessions" ADD CONSTRAINT "focus_sessions_task_id_user_id_fkey" FOREIGN KEY ("task_id", "user_id") REFERENCES "tasks"("id", "user_id") ON DELETE SET NULL ("task_id") ON UPDATE NO ACTION;
ALTER TABLE "focus_sessions" ADD CONSTRAINT "focus_sessions_goal_id_user_id_fkey" FOREIGN KEY ("goal_id", "user_id") REFERENCES "goals"("id", "user_id") ON DELETE SET NULL ("goal_id") ON UPDATE NO ACTION;
