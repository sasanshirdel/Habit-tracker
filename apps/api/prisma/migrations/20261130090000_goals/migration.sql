-- P4-01 (ADR-0039): goals — model, types, priority, status, success criteria, archiving, soft
-- delete. Additive only: four new enum types and one new table with its keys; no existing table is
-- altered. Rollback before real data exists: drop table goals; drop the four goal_* types.

-- CreateEnum
CREATE TYPE "goal_type" AS ENUM ('personal', 'professional', 'financial', 'health', 'learning', 'outcome', 'process', 'numeric', 'custom');

-- CreateEnum
CREATE TYPE "goal_priority" AS ENUM ('low', 'medium', 'high', 'critical');

-- CreateEnum
CREATE TYPE "goal_status" AS ENUM ('not_started', 'in_progress', 'on_hold', 'completed', 'abandoned');

-- CreateEnum
CREATE TYPE "goal_visibility" AS ENUM ('private');

-- CreateTable
CREATE TABLE "goals" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "category_id" UUID,
    "type" "goal_type" NOT NULL,
    "custom_type" TEXT,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "success_criteria" TEXT,
    "target_value" DECIMAL(15,3),
    "target_unit" TEXT,
    "start_date" DATE NOT NULL,
    "target_date" DATE,
    "priority" "goal_priority" NOT NULL DEFAULT 'medium',
    "status" "goal_status" NOT NULL DEFAULT 'not_started',
    "visibility" "goal_visibility" NOT NULL DEFAULT 'private',
    "completed_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "archived_at" TIMESTAMPTZ(3),
    "deleted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "goals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "goals_title_check" CHECK (char_length("title") BETWEEN 1 AND 200),
    CONSTRAINT "goals_description_check" CHECK ("description" IS NULL OR char_length("description") BETWEEN 1 AND 2000),
    CONSTRAINT "goals_success_criteria_check" CHECK ("success_criteria" IS NULL OR char_length("success_criteria") BETWEEN 1 AND 1000),
    -- Exactly the custom goals carry a type label.
    CONSTRAINT "goals_custom_type_check" CHECK (
        ("type" = 'custom') = ("custom_type" IS NOT NULL)
        AND ("custom_type" IS NULL OR char_length("custom_type") BETWEEN 1 AND 40)
    ),
    CONSTRAINT "goals_target_value_check" CHECK (
        "target_value" IS NULL OR "target_value" BETWEEN 0 AND 999999999999.999
    ),
    CONSTRAINT "goals_numeric_target_check" CHECK ("type" <> 'numeric' OR "target_value" IS NOT NULL),
    CONSTRAINT "goals_target_unit_check" CHECK (
        "target_unit" IS NULL OR ("target_value" IS NOT NULL AND char_length("target_unit") BETWEEN 1 AND 24)
    ),
    CONSTRAINT "goals_dates_check" CHECK ("target_date" IS NULL OR "target_date" >= "start_date"),
    CONSTRAINT "goals_completed_at_check" CHECK (("status" = 'completed') = ("completed_at" IS NOT NULL)),
    CONSTRAINT "goals_version_check" CHECK ("version" >= 1)
);

-- CreateIndex
CREATE UNIQUE INDEX "goals_id_user_id_key" ON "goals"("id", "user_id");

-- CreateIndex
CREATE INDEX "goals_user_id_archived_at_deleted_at_idx" ON "goals"("user_id", "archived_at", "deleted_at");

-- CreateIndex
CREATE INDEX "goals_category_id_user_id_idx" ON "goals"("category_id", "user_id");

-- CreateIndex
CREATE INDEX "goals_deleted_at_idx" ON "goals"("deleted_at");

-- AddForeignKey
ALTER TABLE "goals" ADD CONSTRAINT "goals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: the category must be one of the owner's (composite key). Deleting the category
-- clears only category_id (PostgreSQL 15+ column list), so the goal stays and becomes
-- uncategorised. schema.prisma declares it as onDelete: SetNull (it cannot express the column
-- list), see ADR-0039.
ALTER TABLE "goals" ADD CONSTRAINT "goals_category_id_user_id_fkey" FOREIGN KEY ("category_id", "user_id") REFERENCES "habit_categories"("id", "user_id") ON DELETE SET NULL ("category_id") ON UPDATE NO ACTION;
