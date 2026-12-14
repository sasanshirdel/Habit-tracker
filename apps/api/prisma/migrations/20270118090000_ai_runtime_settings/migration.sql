-- P10-09 part 1 (ADR-0096): runtime AI settings the super-admin changes without a redeploy.
--
-- `ai_runtime_settings` — a singleton (id = 1) of admin overrides read by `AiGateway` on every
-- call. Every override column is NULL by default = the environment value applies, and the row is
-- inserted here with no override, so applying this migration changes nothing for customers.
--
-- - `provider_enabled` — FALSE switches the configured provider off (every AI call answers 503
--   `AI_UNAVAILABLE`, reason `disabled_by_admin`). TRUE never configures or activates a provider:
--   which provider runs, and its API key, stay in the environment / secret store.
-- - `model` — one of the server-configured model options (`AI_MODEL` + `AI_MODEL_OPTIONS`),
--   validated by the API on write and ignored on read when it is no longer configured.
-- - quota / rate / budget overrides — same ranges as their `AI_*` environment variables (CHECKs).
--   The monthly limits of a plan (`ai.monthly_requests` / `ai.monthly_tokens`, ADR-0075) still
--   win over the global monthly override.
--
-- System data: no `user_id`, no foreign key, no credential, not exported.
--
-- Additive only: one new table and its row; nothing that existed changes.
-- Rollback: DROP TABLE "ai_runtime_settings";

-- CreateTable
CREATE TABLE "ai_runtime_settings" (
    "id" SMALLINT NOT NULL DEFAULT 1,
    "provider_enabled" BOOLEAN NOT NULL DEFAULT true,
    "model" TEXT,
    "quota_daily_requests" INTEGER,
    "quota_daily_tokens" INTEGER,
    "quota_monthly_requests" INTEGER,
    "quota_monthly_tokens" INTEGER,
    "rate_per_minute" INTEGER,
    "budget_monthly_micros" BIGINT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_runtime_settings_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "ai_runtime_settings" ADD CONSTRAINT "ai_runtime_settings_singleton_check"
    CHECK ("id" = 1);
ALTER TABLE "ai_runtime_settings" ADD CONSTRAINT "ai_runtime_settings_model_check"
    CHECK ("model" IS NULL OR ("model" ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]*$' AND char_length("model") <= 128));
ALTER TABLE "ai_runtime_settings" ADD CONSTRAINT "ai_runtime_settings_quotas_check"
    CHECK (
        ("quota_daily_requests" IS NULL OR "quota_daily_requests" BETWEEN 0 AND 100000)
        AND ("quota_daily_tokens" IS NULL OR "quota_daily_tokens" BETWEEN 0 AND 100000000)
        AND ("quota_monthly_requests" IS NULL OR "quota_monthly_requests" BETWEEN 0 AND 1000000)
        AND ("quota_monthly_tokens" IS NULL OR "quota_monthly_tokens" BETWEEN 0 AND 1000000000)
        AND ("rate_per_minute" IS NULL OR "rate_per_minute" BETWEEN 1 AND 10000)
        AND ("budget_monthly_micros" IS NULL OR "budget_monthly_micros" BETWEEN 0 AND 9007199254740991)
    );

INSERT INTO "ai_runtime_settings" ("id") VALUES (1) ON CONFLICT ("id") DO NOTHING;
