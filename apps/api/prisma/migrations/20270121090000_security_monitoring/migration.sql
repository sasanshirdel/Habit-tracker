-- P10-13 part 1 (ADR-0099): security monitoring — the store of aggregated customer-side signals.
--
-- `security_signal_events` — failed customer sign-ins, sign-in lockouts, attempts refused while
-- locked, sign-in attempts on suspended accounts and rate-limit trips (any route), counted in memory
-- by each API process and written at most once a minute: one row per (type, detail, client network
-- prefix) and aggregation window with a count. Each row holds only: the window, the last time a
-- signal was counted, the type, an optional identifier-like detail (the exceeded rate-limit policy
-- name) and the client's **network prefix** (IPv4 /24, IPv6 /48 — the same minimisation as
-- `admin_audit_events.ip_prefix`). Never an e-mail address, user id, session id, token, message or
-- URL (CHECKs bound every column). Admin security events are NOT copied here: the security view
-- reads them from the hash-chained admin audit log. Kept 90 days (daily purge job).
--
-- System data: no `user_id`, no foreign key, not exported.
--
-- Additive only: one new table and its indexes; nothing that existed changes.
-- Rollback: DROP TABLE "security_signal_events";

-- CreateTable
CREATE TABLE "security_signal_events" (
    "id" UUID NOT NULL,
    "first_seen_at" TIMESTAMPTZ(3) NOT NULL,
    "last_seen_at" TIMESTAMPTZ(3) NOT NULL,
    "type" TEXT NOT NULL,
    "detail" TEXT,
    "ip_prefix" TEXT,
    "count" INTEGER NOT NULL,

    CONSTRAINT "security_signal_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "security_signal_events_first_seen_at_idx" ON "security_signal_events"("first_seen_at");

-- CreateIndex
CREATE INDEX "security_signal_events_type_first_seen_at_idx" ON "security_signal_events"("type", "first_seen_at");

ALTER TABLE "security_signal_events" ADD CONSTRAINT "security_signal_events_type_check"
    CHECK ("type" IN ('customer_sign_in_failed', 'customer_sign_in_lockout',
        'customer_sign_in_locked', 'customer_suspended_sign_in', 'rate_limited'));
ALTER TABLE "security_signal_events" ADD CONSTRAINT "security_signal_events_detail_check"
    CHECK ("detail" IS NULL OR "detail" ~ '^[a-z0-9][a-z0-9_.,-]{0,63}$');
ALTER TABLE "security_signal_events" ADD CONSTRAINT "security_signal_events_ip_prefix_check"
    CHECK ("ip_prefix" IS NULL OR ("ip_prefix" ~ '^[0-9a-f.:]+/(24|48)$' AND char_length("ip_prefix") <= 64));
ALTER TABLE "security_signal_events" ADD CONSTRAINT "security_signal_events_count_check"
    CHECK ("count" >= 1);
ALTER TABLE "security_signal_events" ADD CONSTRAINT "security_signal_events_window_check"
    CHECK ("last_seen_at" >= "first_seen_at");
