-- P6-01 (ADR-0055): stored values of the metric registry for closed periods, and the triggers
-- that mark them stale when a correction touches a date they cover. Additive only: one enum, one
-- table, functions and triggers; no existing row is changed, no extension is added.
-- Rollback before real data depends on it: drop the triggers and functions below, the table
-- analytics_snapshots and the type analytics_granularity (the snapshots are derived data and are
-- recomputed by the worker).

-- CreateEnum
CREATE TYPE "analytics_granularity" AS ENUM ('day', 'week', 'month');

-- CreateTable
CREATE TABLE "analytics_snapshots" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "metric_id" TEXT NOT NULL,
    "granularity" "analytics_granularity" NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "value" JSONB NOT NULL,
    "definition_version" INTEGER NOT NULL,
    "computed_at" TIMESTAMPTZ(3) NOT NULL,
    "stale_since" TIMESTAMPTZ(3),

    CONSTRAINT "analytics_snapshots_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "analytics_snapshots_period_check" CHECK ("period_end" >= "period_start" AND "period_end" - "period_start" <= 30),
    CONSTRAINT "analytics_snapshots_metric_id_check" CHECK ("metric_id" ~ '^[a-z]+\.[a-z_]+$'),
    CONSTRAINT "analytics_snapshots_definition_version_check" CHECK ("definition_version" >= 1)
);

-- CreateIndex
CREATE UNIQUE INDEX "analytics_snapshots_user_id_metric_id_granularity_period_start_key" ON "analytics_snapshots"("user_id", "metric_id", "granularity", "period_start");

-- CreateIndex
CREATE INDEX "analytics_snapshots_user_id_period_end_idx" ON "analytics_snapshots"("user_id", "period_end");

-- CreateIndex
CREATE INDEX "analytics_snapshots_stale_since_idx" ON "analytics_snapshots"("stale_since");

-- AddForeignKey
ALTER TABLE "analytics_snapshots" ADD CONSTRAINT "analytics_snapshots_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Corrections (ADR-0055 §4): a write that changes what a closed period's metrics depend on marks
-- every snapshot of that user whose period ends on or after the earliest affected local date.
-- Instants are turned into local dates of the profile time zone first. The mark is
-- always a fresh clock_timestamp(): the recompute job clears it only if it is unchanged since it
-- read the row (compare-and-set), so a correction racing a recompute is never lost.
CREATE FUNCTION "analytics_mark_stale"(p_user_id UUID, p_from DATE) RETURNS void
LANGUAGE sql AS $$
  UPDATE "analytics_snapshots" SET "stale_since" = clock_timestamp()
  WHERE "user_id" = p_user_id AND "period_end" >= p_from;
$$;

-- The local date of an instant in the user's profile time zone (UTC without preferences). Should
-- the database not know the zone, the UTC date minus one day is used instead: never later than the
-- local date in any zone (UTC−12..UTC+14), so marking errs on the side of recomputing and a
-- correction is never refused because of this trigger.
CREATE FUNCTION "analytics_local_date"(p_user_id UUID, p_at TIMESTAMPTZ) RETURNS DATE
LANGUAGE plpgsql STABLE AS $$
DECLARE
  zone TEXT;
BEGIN
  IF p_at IS NULL THEN RETURN NULL; END IF;
  SELECT "timezone" INTO zone FROM "user_preferences" WHERE "user_id" = p_user_id;
  RETURN (p_at AT TIME ZONE COALESCE(zone, 'UTC'))::date;
EXCEPTION WHEN OTHERS THEN
  RETURN (p_at AT TIME ZONE 'UTC')::date - 1;
END $$;

CREATE FUNCTION "analytics_stale_habit_occurrences"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM "analytics_mark_stale"(OLD."user_id", OLD."local_date"); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM "analytics_mark_stale"(NEW."user_id", NEW."local_date"); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "analytics_stale_habit_occurrences"
  AFTER INSERT OR UPDATE OR DELETE ON "habit_occurrences"
  FOR EACH ROW EXECUTE FUNCTION "analytics_stale_habit_occurrences"();

CREATE FUNCTION "analytics_stale_habit_schedule_versions"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM "analytics_mark_stale"(OLD."user_id", OLD."effective_from"); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM "analytics_mark_stale"(NEW."user_id", NEW."effective_from"); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "analytics_stale_habit_schedule_versions"
  AFTER INSERT OR UPDATE OR DELETE ON "habit_schedule_versions"
  FOR EACH ROW EXECUTE FUNCTION "analytics_stale_habit_schedule_versions"();

CREATE FUNCTION "analytics_stale_habit_pauses"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM "analytics_mark_stale"(OLD."user_id", OLD."starts_on"); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM "analytics_mark_stale"(NEW."user_id", NEW."starts_on"); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "analytics_stale_habit_pauses"
  AFTER INSERT OR UPDATE OR DELETE ON "habit_pauses"
  FOR EACH ROW EXECUTE FUNCTION "analytics_stale_habit_pauses"();

-- A habit's start, end, archive or deletion changes every period since it started.
CREATE FUNCTION "analytics_stale_habits"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM "analytics_mark_stale"(OLD."user_id", OLD."starts_on"); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM "analytics_mark_stale"(NEW."user_id", NEW."starts_on"); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "analytics_stale_habits"
  AFTER INSERT OR DELETE OR UPDATE OF "starts_on", "ends_on", "archived_at", "deleted_at" ON "habits"
  FOR EACH ROW EXECUTE FUNCTION "analytics_stale_habits"();

CREATE FUNCTION "analytics_stale_tasks"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN
    PERFORM "analytics_mark_stale"(OLD."user_id", LEAST(OLD."due_date",
      "analytics_local_date"(OLD."user_id", OLD."completed_at"),
      "analytics_local_date"(OLD."user_id", OLD."archived_at")));
  END IF;
  IF TG_OP <> 'DELETE' THEN
    PERFORM "analytics_mark_stale"(NEW."user_id", LEAST(NEW."due_date",
      "analytics_local_date"(NEW."user_id", NEW."completed_at"),
      "analytics_local_date"(NEW."user_id", NEW."archived_at")));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "analytics_stale_tasks"
  AFTER INSERT OR DELETE OR UPDATE OF "status", "due_date", "completed_at", "archived_at", "deleted_at" ON "tasks"
  FOR EACH ROW EXECUTE FUNCTION "analytics_stale_tasks"();

-- A goal's state or target changes every period since its start date.
CREATE FUNCTION "analytics_stale_goals"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM "analytics_mark_stale"(OLD."user_id", OLD."start_date"); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM "analytics_mark_stale"(NEW."user_id", NEW."start_date"); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "analytics_stale_goals"
  AFTER INSERT OR DELETE OR UPDATE OF "status", "start_date", "target_date", "target_value", "completed_at", "archived_at", "deleted_at" ON "goals"
  FOR EACH ROW EXECUTE FUNCTION "analytics_stale_goals"();

CREATE FUNCTION "analytics_stale_goal_progress_entries"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM "analytics_mark_stale"(OLD."user_id", OLD."entry_date"); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM "analytics_mark_stale"(NEW."user_id", NEW."entry_date"); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "analytics_stale_goal_progress_entries"
  AFTER INSERT OR DELETE ON "goal_progress_entries"
  FOR EACH ROW EXECUTE FUNCTION "analytics_stale_goal_progress_entries"();

-- Adding or removing a milestone changes its goal's share since the goal's start date.
CREATE FUNCTION "analytics_stale_goal_milestones"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  r RECORD;
BEGIN
  IF TG_OP = 'DELETE' THEN r := OLD; ELSE r := NEW; END IF;
  PERFORM "analytics_mark_stale"(r."user_id",
    (SELECT g."start_date" FROM "goals" g WHERE g."id" = r."goal_id"));
  RETURN NULL;
END $$;
CREATE TRIGGER "analytics_stale_goal_milestones"
  AFTER INSERT OR DELETE OR UPDATE OF "done", "completed_at" ON "goal_milestones"
  FOR EACH ROW EXECUTE FUNCTION "analytics_stale_goal_milestones"();

CREATE FUNCTION "analytics_stale_focus_sessions"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' THEN PERFORM "analytics_mark_stale"(OLD."user_id", "analytics_local_date"(OLD."user_id", OLD."started_at")); END IF;
  IF TG_OP <> 'DELETE' THEN PERFORM "analytics_mark_stale"(NEW."user_id", "analytics_local_date"(NEW."user_id", NEW."started_at")); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "analytics_stale_focus_sessions"
  AFTER INSERT OR DELETE OR UPDATE OF "kind", "status", "started_at", "ended_at", "actual_seconds" ON "focus_sessions"
  FOR EACH ROW EXECUTE FUNCTION "analytics_stale_focus_sessions"();

-- A new time zone, week start or calendar re-cuts every period: the user's snapshots are dropped
-- (derived data) and rebuilt by the worker; reads compute live meanwhile.
CREATE FUNCTION "analytics_reset_on_preferences"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."timezone" IS DISTINCT FROM OLD."timezone" OR NEW."week_start" IS DISTINCT FROM OLD."week_start"
     OR NEW."calendar" IS DISTINCT FROM OLD."calendar" THEN
    DELETE FROM "analytics_snapshots" WHERE "user_id" = NEW."user_id";
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER "analytics_reset_on_preferences"
  AFTER UPDATE OF "timezone", "week_start", "calendar" ON "user_preferences"
  FOR EACH ROW EXECUTE FUNCTION "analytics_reset_on_preferences"();
