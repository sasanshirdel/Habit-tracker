-- P4-04 (ADR-0040): tasks — one level of subtasks, ordered checklists, tags, priority, start/due
-- dates, estimated/actual minutes, notes, archiving, soft delete. Additive only: two new enum types
-- and four new tables with their keys; no existing table is altered. Rollback before real data
-- exists: drop tables task_tag_links, task_checklist_items, task_tags, tasks; drop types
-- task_status, task_priority.

-- CreateEnum
CREATE TYPE "task_status" AS ENUM ('todo', 'in_progress', 'completed', 'cancelled');

-- CreateEnum
CREATE TYPE "task_priority" AS ENUM ('low', 'medium', 'high', 'critical');

-- CreateTable
CREATE TABLE "tasks" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "parent_id" UUID,
    "category_id" UUID,
    "title" TEXT NOT NULL,
    "notes" TEXT,
    "status" "task_status" NOT NULL DEFAULT 'todo',
    "priority" "task_priority" NOT NULL DEFAULT 'medium',
    "start_date" DATE,
    "due_date" DATE,
    "estimated_minutes" INTEGER,
    "actual_minutes" INTEGER,
    "completed_at" TIMESTAMPTZ(3),
    "version" INTEGER NOT NULL DEFAULT 1,
    "archived_at" TIMESTAMPTZ(3),
    "deleted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "tasks_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "tasks_title_check" CHECK (char_length("title") BETWEEN 1 AND 200),
    CONSTRAINT "tasks_notes_check" CHECK ("notes" IS NULL OR char_length("notes") BETWEEN 1 AND 5000),
    CONSTRAINT "tasks_parent_check" CHECK ("parent_id" IS NULL OR "parent_id" <> "id"),
    CONSTRAINT "tasks_dates_check" CHECK ("due_date" IS NULL OR "start_date" IS NULL OR "due_date" >= "start_date"),
    CONSTRAINT "tasks_estimated_minutes_check" CHECK ("estimated_minutes" IS NULL OR "estimated_minutes" BETWEEN 1 AND 100000),
    CONSTRAINT "tasks_actual_minutes_check" CHECK ("actual_minutes" IS NULL OR "actual_minutes" BETWEEN 0 AND 100000),
    CONSTRAINT "tasks_completed_at_check" CHECK (("status" = 'completed') = ("completed_at" IS NOT NULL)),
    CONSTRAINT "tasks_version_check" CHECK ("version" >= 1)
);

-- CreateTable
CREATE TABLE "task_checklist_items" (
    "id" UUID NOT NULL,
    "task_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "done" BOOLEAN NOT NULL DEFAULT false,
    "position" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "task_checklist_items_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "task_checklist_items_title_check" CHECK (char_length("title") BETWEEN 1 AND 200),
    CONSTRAINT "task_checklist_items_position_check" CHECK ("position" >= 0)
);

-- CreateTable
CREATE TABLE "task_tags" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "name_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "task_tags_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "task_tags_name_check" CHECK (char_length("name") BETWEEN 1 AND 40),
    CONSTRAINT "task_tags_name_key_check" CHECK (char_length("name_key") BETWEEN 1 AND 80)
);

-- CreateTable
CREATE TABLE "task_tag_links" (
    "task_id" UUID NOT NULL,
    "tag_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "task_tag_links_pkey" PRIMARY KEY ("task_id","tag_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "tasks_id_user_id_key" ON "tasks"("id", "user_id");

-- CreateIndex
CREATE INDEX "tasks_user_id_archived_at_deleted_at_idx" ON "tasks"("user_id", "archived_at", "deleted_at");

-- CreateIndex
CREATE INDEX "tasks_parent_id_user_id_idx" ON "tasks"("parent_id", "user_id");

-- CreateIndex
CREATE INDEX "tasks_category_id_user_id_idx" ON "tasks"("category_id", "user_id");

-- CreateIndex
CREATE INDEX "tasks_deleted_at_idx" ON "tasks"("deleted_at");

-- CreateIndex
CREATE INDEX "task_checklist_items_task_id_user_id_idx" ON "task_checklist_items"("task_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "task_tags_id_user_id_key" ON "task_tags"("id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "task_tags_user_id_name_key_key" ON "task_tags"("user_id", "name_key");

-- CreateIndex
CREATE INDEX "task_tag_links_tag_id_user_id_idx" ON "task_tag_links"("tag_id", "user_id");

-- CreateIndex
CREATE INDEX "task_tag_links_task_id_user_id_idx" ON "task_tag_links"("task_id", "user_id");

-- AddForeignKey
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: a subtask's parent is one of the owner's tasks (composite key); erasing the
-- parent erases its subtasks.
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_parent_id_user_id_fkey" FOREIGN KEY ("parent_id", "user_id") REFERENCES "tasks"("id", "user_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey: the category must be one of the owner's (composite key). Deleting the category
-- clears only category_id (PostgreSQL 15+ column list), so the task stays and becomes
-- uncategorised. schema.prisma declares it as onDelete: SetNull (it cannot express the column
-- list), as for goals (ADR-0039, ADR-0040).
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_category_id_user_id_fkey" FOREIGN KEY ("category_id", "user_id") REFERENCES "habit_categories"("id", "user_id") ON DELETE SET NULL ("category_id") ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "task_checklist_items" ADD CONSTRAINT "task_checklist_items_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_checklist_items" ADD CONSTRAINT "task_checklist_items_task_id_user_id_fkey" FOREIGN KEY ("task_id", "user_id") REFERENCES "tasks"("id", "user_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "task_tags" ADD CONSTRAINT "task_tags_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_tag_links" ADD CONSTRAINT "task_tag_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "task_tag_links" ADD CONSTRAINT "task_tag_links_task_id_user_id_fkey" FOREIGN KEY ("task_id", "user_id") REFERENCES "tasks"("id", "user_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "task_tag_links" ADD CONSTRAINT "task_tag_links_tag_id_user_id_fkey" FOREIGN KEY ("tag_id", "user_id") REFERENCES "task_tags"("id", "user_id") ON DELETE CASCADE ON UPDATE NO ACTION;
