-- P10-12 part 2 (ADR-0093): the admin error view's store of unexpected server errors.
--
-- `system_error_events` — one row per request that ended in an *unexpected* 5xx (the global
-- exception filter's `unexpected` errors; known states such as NOT_READY or QUEUE_UNAVAILABLE are
-- not recorded). Each row holds only: when, the request id, the HTTP method, the matched **route
-- template** (e.g. `/api/v1/habits/:id` — never the concrete URL or its query), the status, the API
-- error code, the error's class name and an optional driver / library error code (e.g. `P2034`).
-- Never a message, stack trace, body, header, address, user id or session id (CHECKs bound every
-- column to identifier-like text). Kept at most 30 days (pruned by the API; the admin read never
-- shows older rows).
--
-- System data: no `user_id`, no foreign key, not exported.
--
-- Additive only: one new table and its index; nothing that existed changes.
-- Rollback: DROP TABLE "system_error_events";

-- CreateTable
CREATE TABLE "system_error_events" (
    "id" UUID NOT NULL,
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "request_id" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "route" TEXT,
    "status" SMALLINT NOT NULL,
    "code" TEXT NOT NULL,
    "error_class" TEXT,
    "error_code" TEXT,

    CONSTRAINT "system_error_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "system_error_events_occurred_at_idx" ON "system_error_events"("occurred_at");

ALTER TABLE "system_error_events" ADD CONSTRAINT "system_error_events_request_id_check"
    CHECK ("request_id" ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$');
ALTER TABLE "system_error_events" ADD CONSTRAINT "system_error_events_method_check"
    CHECK ("method" IN ('GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'OTHER'));
ALTER TABLE "system_error_events" ADD CONSTRAINT "system_error_events_route_check"
    CHECK ("route" IS NULL OR ("route" ~ '^/[A-Za-z0-9/:_.*-]{0,199}$'));
ALTER TABLE "system_error_events" ADD CONSTRAINT "system_error_events_status_check"
    CHECK ("status" BETWEEN 500 AND 599);
ALTER TABLE "system_error_events" ADD CONSTRAINT "system_error_events_code_check"
    CHECK ("code" ~ '^[A-Z][A-Z0-9_]{0,63}$');
ALTER TABLE "system_error_events" ADD CONSTRAINT "system_error_events_error_class_check"
    CHECK ("error_class" IS NULL OR "error_class" ~ '^[A-Za-z_$][A-Za-z0-9_$]{0,99}$');
ALTER TABLE "system_error_events" ADD CONSTRAINT "system_error_events_error_code_check"
    CHECK ("error_code" IS NULL OR "error_code" ~ '^[A-Za-z0-9_.-]{1,40}$');
