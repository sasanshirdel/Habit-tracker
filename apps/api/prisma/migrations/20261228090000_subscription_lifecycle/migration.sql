-- P9-03 (#79, ADR-0076): subscription lifecycle — no payment provider.
--
-- A `user_plan_assignments` row is the user's subscription. This migration widens its status to
-- the lifecycle states, adds the renewal mode and the grace cutoff, keeps "at most one live
-- subscription per user", and adds the append-only `subscription_events` history (direct user
-- FK, ON DELETE CASCADE, exported in the `billing` section).
--
-- Rollback before real data depends on it: drop `subscription_events` and the function
-- `subscription_events_guard`, drop the two new columns, restore the P9-01 status CHECK and
-- partial unique index (only after moving rows in the new states back to active/expired).

ALTER TABLE "user_plan_assignments" DROP CONSTRAINT "user_plan_assignments_status_check";
ALTER TABLE "user_plan_assignments" ADD CONSTRAINT "user_plan_assignments_status_check" CHECK (
    "status" IN ('trial', 'active', 'past_due', 'grace', 'canceled', 'suspended', 'expired', 'refunded')
);

ALTER TABLE "user_plan_assignments"
    ADD COLUMN "renewal" TEXT NOT NULL DEFAULT 'manual',
    ADD COLUMN "grace_ends_at" TIMESTAMPTZ(3);

ALTER TABLE "user_plan_assignments" ADD CONSTRAINT "user_plan_assignments_renewal_check" CHECK (
    "renewal" IN ('manual', 'auto')
);
-- Past due and grace always have a period that ended and a cutoff after which the plan is lost.
ALTER TABLE "user_plan_assignments" ADD CONSTRAINT "user_plan_assignments_grace_check" CHECK (
    "status" NOT IN ('past_due', 'grace')
    OR ("ends_at" IS NOT NULL AND "grace_ends_at" IS NOT NULL AND "grace_ends_at" >= "ends_at")
);

-- At most one live subscription per user (was: one active / trial). Same index name.
DROP INDEX "user_plan_assignments_one_current_per_user";
CREATE UNIQUE INDEX "user_plan_assignments_one_current_per_user" ON "user_plan_assignments"("user_id")
    WHERE "status" IN ('trial', 'active', 'past_due', 'grace', 'suspended');

-- What the hourly lifecycle scan looks for (SQL only).
CREATE INDEX "user_plan_assignments_lifecycle_due_idx" ON "user_plan_assignments"("status", "ends_at")
    WHERE "status" IN ('trial', 'active', 'canceled');
CREATE INDEX "user_plan_assignments_grace_due_idx" ON "user_plan_assignments"("grace_ends_at")
    WHERE "status" IN ('past_due', 'grace');

CREATE TABLE "subscription_events" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "assignment_id" UUID NOT NULL,
    "event" TEXT NOT NULL,
    "from_status" TEXT,
    "to_status" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "event_key" TEXT,
    "period_ends_at" TIMESTAMPTZ(3),
    "grace_ends_at" TIMESTAMPTZ(3),
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "subscription_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "subscription_events_event_check" CHECK ("event" IN (
        'start_trial', 'activate', 'admin_grant', 'renew', 'payment_failed', 'period_ended',
        'recover', 'cancel', 'resume', 'suspend', 'reinstate', 'expire', 'refund'
    )),
    CONSTRAINT "subscription_events_from_status_check" CHECK ("from_status" IS NULL OR "from_status" IN (
        'trial', 'active', 'past_due', 'grace', 'canceled', 'suspended', 'expired', 'refunded'
    )),
    CONSTRAINT "subscription_events_to_status_check" CHECK ("to_status" IN (
        'trial', 'active', 'past_due', 'grace', 'canceled', 'suspended', 'expired', 'refunded'
    )),
    CONSTRAINT "subscription_events_source_check" CHECK (
        "source" IN ('system', 'job', 'admin', 'future_provider')
    ),
    CONSTRAINT "subscription_events_event_key_check" CHECK (
        "event_key" IS NULL OR char_length("event_key") BETWEEN 1 AND 200
    )
);

CREATE INDEX "subscription_events_user_id_occurred_at_idx" ON "subscription_events"("user_id", "occurred_at");
CREATE INDEX "subscription_events_assignment_id_idx" ON "subscription_events"("assignment_id");
-- Idempotency: one event per (user, key); NULL keys never collide.
CREATE UNIQUE INDEX "subscription_events_user_id_event_key_key" ON "subscription_events"("user_id", "event_key");

ALTER TABLE "subscription_events" ADD CONSTRAINT "subscription_events_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "subscription_events" ADD CONSTRAINT "subscription_events_assignment_id_fkey"
    FOREIGN KEY ("assignment_id") REFERENCES "user_plan_assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Append-only: a history row is never changed. Rows go only with their user or assignment
-- (cascade); application code never deletes them.
CREATE FUNCTION "subscription_events_guard"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'subscription_events: history is append-only'
    USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER "subscription_events_append_only"
  BEFORE UPDATE ON "subscription_events"
  FOR EACH ROW EXECUTE FUNCTION "subscription_events_guard"();
