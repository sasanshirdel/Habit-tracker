-- P10-12 part 1 (ADR-0091): module switches and maintenance mode.
--
-- 1. `feature_flags` — one row per optional module an admin has switched (key → enabled). The
--    registry of switchable modules lives in code (`SYSTEM_MODULES`); a module without a row is
--    at its registry default (on), so this migration inserts no flag rows and nothing changes for
--    customers when it is applied.
-- 2. `system_maintenance` — exactly one row (`id` = 1), inserted here with maintenance off.
--
-- Both tables are system data: no `user_id`, no foreign key, not exported. Switching a module off
-- never touches the module's own tables (user data is kept).
--
-- Additive only: two new tables and one row; nothing that existed changes.
-- Rollback: DROP TABLE "system_maintenance"; DROP TABLE "feature_flags";

-- CreateTable
CREATE TABLE "feature_flags" (
    "key" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "feature_flags_pkey" PRIMARY KEY ("key")
);

ALTER TABLE "feature_flags" ADD CONSTRAINT "feature_flags_key_check"
    CHECK ("key" ~ '^[a-z][a-z_]{1,39}$');

-- CreateTable
CREATE TABLE "system_maintenance" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "message_en" TEXT,
    "message_fa" TEXT,
    "retry_after_seconds" INTEGER,
    "started_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "system_maintenance_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "system_maintenance" ADD CONSTRAINT "system_maintenance_singleton_check"
    CHECK ("id" = 1);
ALTER TABLE "system_maintenance" ADD CONSTRAINT "system_maintenance_message_en_check"
    CHECK ("message_en" IS NULL OR char_length("message_en") BETWEEN 1 AND 500);
ALTER TABLE "system_maintenance" ADD CONSTRAINT "system_maintenance_message_fa_check"
    CHECK ("message_fa" IS NULL OR char_length("message_fa") BETWEEN 1 AND 500);
ALTER TABLE "system_maintenance" ADD CONSTRAINT "system_maintenance_retry_after_check"
    CHECK ("retry_after_seconds" IS NULL OR "retry_after_seconds" BETWEEN 60 AND 86400);
ALTER TABLE "system_maintenance" ADD CONSTRAINT "system_maintenance_started_at_check"
    CHECK ("enabled" = ("started_at" IS NOT NULL));

INSERT INTO "system_maintenance" ("id", "enabled") VALUES (1, false);
