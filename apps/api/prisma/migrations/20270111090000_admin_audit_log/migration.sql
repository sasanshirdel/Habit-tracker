-- P10-05 (#91, ADR-0087): admin audit log — request context, generic targets, redacted
-- before/after state, a tamper-evident hash chain, and indexes for the viewer
-- (`GET /api/v1/admin/audit-events`).
--
-- Extends the append-only `admin_audit_events` of P10-02 (ADR-0085). Request context is
-- minimised: the client address only as its network prefix (IPv4 /24, IPv6 /48 — `ip_prefix`),
-- the `User-Agent` clipped to 256 characters, the request id. `before` / `after` hold redacted
-- state (the application's redaction guard removes any secret-looking key or value first).
--
-- Hash chain: a BEFORE INSERT trigger takes a transaction-scoped advisory lock, reassigns `seq`
-- under it (so `seq` order is the chain order), and sets `prev_hash` to the `hash` of the newest
-- chained row and `hash` = SHA-256(prev_hash || canonical JSON of the row). Whatever a writer
-- passes for `seq`, `prev_hash` or `hash` is overwritten. The lock is held until the writer's
-- transaction ends, so concurrent writers chain one after another; a rolled-back row never
-- becomes a predecessor. `admin_audit_events_chain_break()` recomputes the chain and returns the
-- `seq` of the first row that does not verify (NULL when intact). Rows written before this
-- migration keep NULL hashes (they cannot be updated) and are outside the chain.
--
-- Actor type `anonymous` is added for unauthenticated admin requests (a failed sign-in, an
-- invalid enrolment token).
--
-- Additive only: nullable columns, one BIGSERIAL (filled for existing rows when added; adding a
-- column fires no row trigger), indexes, CHECKs, two functions and one trigger; the actor-type
-- CHECK is widened (re-created). No existing row changes. Rollback: DROP TRIGGER
-- "admin_audit_events_chain" ON "admin_audit_events"; DROP FUNCTION "admin_audit_events_chain",
-- "admin_audit_events_chain_break", "admin_audit_event_digest"; drop the new columns and indexes
-- (only before any chained record matters).

-- AlterTable
ALTER TABLE "admin_audit_events" ADD COLUMN     "actor_session_id" UUID,
ADD COLUMN     "after" JSONB,
ADD COLUMN     "before" JSONB,
ADD COLUMN     "hash" BYTEA,
ADD COLUMN     "ip_prefix" TEXT,
ADD COLUMN     "prev_hash" BYTEA,
ADD COLUMN     "request_id" TEXT,
ADD COLUMN     "seq" BIGSERIAL NOT NULL,
ADD COLUMN     "target_id" TEXT,
ADD COLUMN     "target_type" TEXT,
ADD COLUMN     "user_agent" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "admin_audit_events_seq_key" ON "admin_audit_events"("seq");

-- CreateIndex
CREATE INDEX "admin_audit_events_actor_admin_id_seq_idx" ON "admin_audit_events"("actor_admin_id", "seq");

-- CreateIndex
CREATE INDEX "admin_audit_events_target_type_target_id_seq_idx" ON "admin_audit_events"("target_type", "target_id", "seq");

-- CreateIndex
CREATE INDEX "admin_audit_events_occurred_at_idx" ON "admin_audit_events"("occurred_at");

-- Constraints Prisma cannot express (names follow <table>_<column>_check).

-- Widened: an unauthenticated admin request is `anonymous` (no admin id, no label).
ALTER TABLE "admin_audit_events" DROP CONSTRAINT "admin_audit_events_actor_type_check";
ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_actor_type_check"
    CHECK (
      ("actor_type" = 'operator' AND "actor_admin_id" IS NULL AND "actor_label" IS NOT NULL)
      OR ("actor_type" = 'admin' AND "actor_admin_id" IS NOT NULL)
      OR ("actor_type" = 'anonymous' AND "actor_admin_id" IS NULL AND "actor_label" IS NULL)
      OR ("actor_type" = 'system' AND "actor_admin_id" IS NULL)
    );

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_actor_session_id_check"
    CHECK ("actor_session_id" IS NULL OR "actor_type" = 'admin');

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_target_check"
    CHECK (
      ("target_type" IS NULL AND "target_id" IS NULL)
      OR (
        "target_type" ~ '^[a-z][a-z_]{0,39}$'
        AND "target_id" IS NOT NULL
        AND char_length("target_id") BETWEEN 1 AND 100
      )
    );

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_request_id_check"
    CHECK ("request_id" IS NULL OR char_length("request_id") BETWEEN 1 AND 128);

-- A network prefix such as `203.0.113.0/24` or `2001:db8:1::/48`, never a full address.
ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_ip_prefix_check"
    CHECK ("ip_prefix" IS NULL OR ("ip_prefix" ~ '/(24|48)$' AND char_length("ip_prefix") <= 64));

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_user_agent_check"
    CHECK ("user_agent" IS NULL OR char_length("user_agent") BETWEEN 1 AND 256);

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_before_check"
    CHECK ("before" IS NULL OR (jsonb_typeof("before") = 'object' AND octet_length("before"::text) <= 4096));

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_after_check"
    CHECK ("after" IS NULL OR (jsonb_typeof("after") = 'object' AND octet_length("after"::text) <= 4096));

ALTER TABLE "admin_audit_events" ADD CONSTRAINT "admin_audit_events_hash_check"
    CHECK (
      ("hash" IS NULL AND "prev_hash" IS NULL)
      OR (octet_length("hash") = 32 AND ("prev_hash" IS NULL OR octet_length("prev_hash") = 32))
    );

-- The canonical digest of one row: SHA-256 over the previous hash and the row's fields as jsonb
-- text (jsonb orders keys deterministically; the instant as epoch milliseconds, so the session
-- time zone never changes it).
CREATE FUNCTION "admin_audit_event_digest"(r "admin_audit_events") RETURNS bytea
LANGUAGE sql STABLE AS $$
  SELECT sha256(
    coalesce(r."prev_hash", '\x'::bytea) || convert_to(jsonb_build_object(
      'v', 1,
      'id', r."id",
      'seq', r."seq",
      'occurredAtMs', (extract(epoch FROM r."occurred_at") * 1000)::bigint,
      'action', r."action",
      'outcome', r."outcome",
      'actorType', r."actor_type",
      'actorAdminId', r."actor_admin_id",
      'actorLabel', r."actor_label",
      'actorSessionId', r."actor_session_id",
      'targetAdminId', r."target_admin_id",
      'targetType', r."target_type",
      'targetId', r."target_id",
      'host', r."host",
      'requestId', r."request_id",
      'ipPrefix', r."ip_prefix",
      'userAgent', r."user_agent",
      'details', r."details",
      'before', r."before",
      'after', r."after"
    )::text, 'UTF8')
  )
$$;

CREATE FUNCTION "admin_audit_events_chain"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Under REPEATABLE READ / SERIALIZABLE the newest committed row could be invisible.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'admin audit events must be written under READ COMMITTED'
      USING ERRCODE = 'check_violation';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('admin_audit_events_chain', 0));
  NEW."seq" := nextval(pg_get_serial_sequence('"admin_audit_events"', 'seq'));
  SELECT e."hash" INTO NEW."prev_hash"
    FROM "admin_audit_events" e
   WHERE e."hash" IS NOT NULL
   ORDER BY e."seq" DESC
   LIMIT 1;
  NEW."hash" := "admin_audit_event_digest"(NEW);
  RETURN NEW;
END;
$$;

CREATE TRIGGER "admin_audit_events_chain"
    BEFORE INSERT ON "admin_audit_events"
    FOR EACH ROW EXECUTE FUNCTION "admin_audit_events_chain"();

-- Verification: the `seq` of the first chained row whose link or digest does not verify, or NULL.
CREATE FUNCTION "admin_audit_events_chain_break"() RETURNS bigint
LANGUAGE plpgsql STABLE AS $$
DECLARE
  r "admin_audit_events";
  previous bytea := NULL;
BEGIN
  FOR r IN SELECT * FROM "admin_audit_events" WHERE "hash" IS NOT NULL ORDER BY "seq" LOOP
    IF r."prev_hash" IS DISTINCT FROM previous OR r."hash" <> "admin_audit_event_digest"(r) THEN
      RETURN r."seq";
    END IF;
    previous := r."hash";
  END LOOP;
  RETURN NULL;
END;
$$;
