-- P4-02 (ADR-0041): goal milestones and measurable progress with an append-only history.
-- Additive only: one new enum type and two new tables with their keys, CHECKs and an append-only
-- trigger; no existing table is altered. Every new table has its own user_id → users key.
-- Rollback before real data exists: drop tables goal_progress_entries, goal_milestones; drop the
-- function goal_progress_entries_append_only; drop type goal_progress_entry_kind.

-- CreateEnum
CREATE TYPE "goal_progress_entry_kind" AS ENUM ('record', 'correction', 'void');

-- CreateTable
CREATE TABLE "goal_milestones" (
    "id" UUID NOT NULL,
    "goal_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT,
    "target_date" DATE,
    "target_amount" DECIMAL(15,3),
    "done" BOOLEAN NOT NULL DEFAULT false,
    "completed_at" TIMESTAMPTZ(3),
    "position" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "goal_milestones_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "goal_milestones_title_check" CHECK (char_length("title") BETWEEN 1 AND 200),
    CONSTRAINT "goal_milestones_description_check" CHECK ("description" IS NULL OR char_length("description") BETWEEN 1 AND 1000),
    CONSTRAINT "goal_milestones_target_amount_check" CHECK (
        "target_amount" IS NULL OR "target_amount" BETWEEN 0 AND 999999999999.999
    ),
    CONSTRAINT "goal_milestones_completed_at_check" CHECK ("done" = ("completed_at" IS NOT NULL)),
    CONSTRAINT "goal_milestones_position_check" CHECK ("position" >= 0)
);

-- CreateTable
CREATE TABLE "goal_progress_entries" (
    "id" UUID NOT NULL,
    "goal_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "kind" "goal_progress_entry_kind" NOT NULL,
    "amount" DECIMAL(15,3),
    "entry_date" DATE NOT NULL,
    "note" TEXT,
    "replaces_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "goal_progress_entries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "goal_progress_entries_note_check" CHECK ("note" IS NULL OR char_length("note") BETWEEN 1 AND 500),
    -- A void carries no amount; every other entry a non-zero one.
    CONSTRAINT "goal_progress_entries_amount_check" CHECK (
        ("kind" = 'void') = ("amount" IS NULL)
        AND ("amount" IS NULL OR ("amount" <> 0 AND "amount" BETWEEN -999999999999.999 AND 999999999999.999))
    ),
    -- Exactly corrections and voids replace an earlier entry (never themselves).
    CONSTRAINT "goal_progress_entries_replaces_check" CHECK (
        ("kind" = 'record') = ("replaces_id" IS NULL)
        AND ("replaces_id" IS NULL OR "replaces_id" <> "id")
    )
);

-- CreateIndex
CREATE INDEX "goal_milestones_goal_id_user_id_idx" ON "goal_milestones"("goal_id", "user_id");

-- CreateIndex
CREATE INDEX "goal_progress_entries_goal_id_user_id_idx" ON "goal_progress_entries"("goal_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "goal_progress_entries_id_goal_id_key" ON "goal_progress_entries"("id", "goal_id");

-- CreateIndex
CREATE UNIQUE INDEX "goal_progress_entries_replaces_id_goal_id_key" ON "goal_progress_entries"("replaces_id", "goal_id");

-- AddForeignKey
ALTER TABLE "goal_milestones" ADD CONSTRAINT "goal_milestones_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "goal_milestones" ADD CONSTRAINT "goal_milestones_goal_id_user_id_fkey" FOREIGN KEY ("goal_id", "user_id") REFERENCES "goals"("id", "user_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "goal_progress_entries" ADD CONSTRAINT "goal_progress_entries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "goal_progress_entries" ADD CONSTRAINT "goal_progress_entries_goal_id_user_id_fkey" FOREIGN KEY ("goal_id", "user_id") REFERENCES "goals"("id", "user_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey: a correction or void replaces an entry of the same goal (composite key).
ALTER TABLE "goal_progress_entries" ADD CONSTRAINT "goal_progress_entries_replaces_id_goal_id_fkey" FOREIGN KEY ("replaces_id", "goal_id") REFERENCES "goal_progress_entries"("id", "goal_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- Append-only history: UPDATE is always refused; DELETE only when it cascades from the goal (purge)
-- or the account (pg_trigger_depth() > 1 inside a referential action), never as a statement of its
-- own. Corrections are new rows (ADR-0041).
CREATE FUNCTION "goal_progress_entries_append_only"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'goal_progress_entries rows are append-only' USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER "goal_progress_entries_append_only"
  BEFORE UPDATE OR DELETE ON "goal_progress_entries"
  FOR EACH ROW EXECUTE FUNCTION "goal_progress_entries_append_only"();
