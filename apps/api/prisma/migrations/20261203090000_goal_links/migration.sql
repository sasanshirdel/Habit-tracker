-- P4-03 (ADR-0042): link habits and tasks to goals. Additive only: one nullable column, one index
-- and one composite foreign key on each of habits and tasks; no data is rewritten.
-- Rollback before real data depends on it: drop the two constraints, indexes and columns.

-- AlterTable
ALTER TABLE "habits" ADD COLUMN "goal_id" UUID;

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN "goal_id" UUID;

-- CreateIndex
CREATE INDEX "habits_goal_id_user_id_idx" ON "habits"("goal_id", "user_id");

-- CreateIndex
CREATE INDEX "tasks_goal_id_user_id_idx" ON "tasks"("goal_id", "user_id");

-- AddForeignKey: the goal must be one of the owner's (composite key, so another user's goal can
-- never be linked). Erasing the goal (purge after its restore window, or account deletion) clears
-- only goal_id (PostgreSQL 15+ column list): the habit stays, unlinked. A soft-deleted or archived
-- goal keeps its links. schema.prisma declares onDelete: SetNull (it cannot express the column
-- list), see ADR-0042.
ALTER TABLE "habits" ADD CONSTRAINT "habits_goal_id_user_id_fkey" FOREIGN KEY ("goal_id", "user_id") REFERENCES "goals"("id", "user_id") ON DELETE SET NULL ("goal_id") ON UPDATE NO ACTION;

-- AddForeignKey: as for habits; the task stays, unlinked.
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_goal_id_user_id_fkey" FOREIGN KEY ("goal_id", "user_id") REFERENCES "goals"("id", "user_id") ON DELETE SET NULL ("goal_id") ON UPDATE NO ACTION;

-- A subtask counts towards a goal through its parent task, so it carries no goal of its own.
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_goal_subtask_check" CHECK ("goal_id" IS NULL OR "parent_id" IS NULL);
