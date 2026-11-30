-- P4-08 (ADR-0046): Eisenhower matrix. Additive only: two nullable columns on tasks; existing tasks
-- stay unclassified (both NULL). No index: the matrix reads the user's active list (≤ 500 rows,
-- already served by tasks_user_id_archived_at_deleted_at_idx) and filters in the same query.
-- Rollback before real data depends on it: drop the constraint, then the two columns.

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN "important" BOOLEAN,
ADD COLUMN "urgent" BOOLEAN;

-- A task is classified on both axes or on neither (the unclassified tray).
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_eisenhower_check" CHECK (("urgent" IS NULL) = ("important" IS NULL));
