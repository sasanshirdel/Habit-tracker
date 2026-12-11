-- P10-02 (#88, ADR-0085): secure owner bootstrap — single-use enrolment tokens and a minimal
-- append-only admin audit trail.
--
-- `admin_enrolment_tokens` holds the single-use, expiring enrolment token the operator CLI
-- (`pnpm --filter @habit/api admin:bootstrap-owner`) prints once to the operator's terminal for a
-- `pending` admin identity. Only the SHA-256 (32 bytes, CHECK) of the 256-bit random token is
-- stored; a token lives at most 30 minutes (CHECK, SECURITY.md §2) and is spent (`used_at`) when
-- enrolment completes. Cascades with its identity.
--
-- `admin_audit_events` is the admin domain's append-only audit trail (bootstrap attempts —
-- success and refusal —, enrolment re-issue and completion). P10-05 extends it (more actions,
-- viewer, retention). No foreign keys, so a record outlives the identities it names; rows can
-- never be updated or deleted (trigger). It never holds a token, password, secret or code.
--
-- Nothing here creates an admin, a password or a token.
--
-- Additive only: two new tables, one trigger function and its triggers; nothing that existed is
-- touched. Rollback (before any audit record matters): DROP TABLE "admin_audit_events",
-- "admin_enrolment_tokens"; DROP FUNCTION "admin_audit_events_append_only".

-- CreateTable
CREATE TABLE "admin_enrolment_tokens" (
    "id" UUID NOT NULL,
    "admin_identity_id" UUID NOT NULL,
    "token_hash" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "used_at" TIMESTAMPTZ(3),

    CONSTRAINT "admin_enrolment_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_audit_events" (
    "id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "actor_type" TEXT NOT NULL,
    "actor_admin_id" UUID,
    "actor_label" TEXT,
    "target_admin_id" UUID,
    "host" TEXT,
    "details" JSONB NOT NULL DEFAULT '{}',
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_audit_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_enrolment_tokens_token_hash_key" ON "admin_enrolment_tokens"("token_hash");

-- CreateIndex
CREATE INDEX "admin_enrolment_tokens_admin_identity_id_idx" ON "admin_enrolment_tokens"("admin_identity_id");

-- CreateIndex
CREATE INDEX "admin_audit_events_action_occurred_at_idx" ON "admin_audit_events"("action", "occurred_at");

-- CreateIndex
CREATE INDEX "admin_audit_events_target_admin_id_occurred_at_idx" ON "admin_audit_events"("target_admin_id", "occurred_at");

-- AddForeignKey
ALTER TABLE "admin_enrolment_tokens" ADD CONSTRAINT "admin_enrolment_tokens_admin_identity_id_fkey" FOREIGN KEY ("admin_identity_id") REFERENCES "admin_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Constraints Prisma cannot express (names follow <table>_<column>_check).

-- SHA-256 digest (32 bytes) of a 256-bit random token, never the token itself.
ALTER TABLE "admin_enrolment_tokens" ADD CONSTRAINT "admin_enrolment_tokens_token_hash_check"
    CHECK (octet_length("token_hash") = 32);

-- Short-lived by construction: whatever the CLI is asked for, a token expires within 30 minutes.
ALTER TABLE "admin_enrolment_tokens" ADD CONSTRAINT "admin_enrolment_tokens_expires_at_check"
    CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '30 minutes');

ALTER TABLE "admin_enrolment_tokens" ADD CONSTRAINT "admin_enrolment_tokens_used_at_check"
    CHECK ("used_at" IS NULL OR "used_at" >= "created_at");

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_action_check"
    CHECK ("action" ~ '^admin(\.[a-z][a-z0-9_]*){1,4}$' AND char_length("action") <= 100);

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_outcome_check"
    CHECK ("outcome" IN ('success', 'refused'));

-- Who acted: an operator at a shell (named by `actor_label`), an admin (by id), or the system.
ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_actor_type_check"
    CHECK (
      ("actor_type" = 'operator' AND "actor_admin_id" IS NULL AND "actor_label" IS NOT NULL)
      OR ("actor_type" = 'admin' AND "actor_admin_id" IS NOT NULL)
      OR ("actor_type" = 'system' AND "actor_admin_id" IS NULL)
    );

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_actor_label_check"
    CHECK ("actor_label" IS NULL OR char_length("actor_label") BETWEEN 1 AND 200);

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_host_check"
    CHECK ("host" IS NULL OR char_length("host") BETWEEN 1 AND 255);

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_details_check"
    CHECK (jsonb_typeof("details") = 'object' AND octet_length("details"::text) <= 4096);

-- Append-only: an audit record is never changed or removed (not even by the application role's
-- ordinary statements; dropping the trigger is a reviewed migration).
CREATE FUNCTION "admin_audit_events_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'admin audit events are append-only' USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER "admin_audit_events_append_only_row"
    BEFORE UPDATE OR DELETE ON "admin_audit_events"
    FOR EACH ROW EXECUTE FUNCTION "admin_audit_events_append_only"();

CREATE TRIGGER "admin_audit_events_append_only_truncate"
    BEFORE TRUNCATE ON "admin_audit_events"
    FOR EACH STATEMENT EXECUTE FUNCTION "admin_audit_events_append_only"();
