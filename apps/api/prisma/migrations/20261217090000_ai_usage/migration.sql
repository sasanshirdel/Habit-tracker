-- P7-02 (ADR-0062): AI usage ledger, per-user quota counters and the global budget counter.
-- `ai_usage_events` and `ai_usage_counters` are per user (cascade with the account); the ledger
-- holds metadata only (feature, provider, model, prompt key/version, tokens, cost, status, error
-- code, latency) — never a prompt or a model answer. `ai_budget_counters` holds global totals
-- only (no user_id). Additive only: three new tables; no existing data is touched.
-- Rollback before real data depends on it: drop the tables ai_usage_events, ai_usage_counters
-- and ai_budget_counters.

-- CreateTable
CREATE TABLE "ai_usage_events" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "request_id" UUID,
    "feature" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "model" TEXT,
    "prompt_key" TEXT,
    "prompt_version" INTEGER,
    "status" TEXT NOT NULL,
    "error_code" TEXT,
    "reserved_tokens" INTEGER NOT NULL DEFAULT 0,
    "input_tokens" INTEGER NOT NULL DEFAULT 0,
    "output_tokens" INTEGER NOT NULL DEFAULT 0,
    "total_tokens" INTEGER NOT NULL DEFAULT 0,
    "cost_micros" BIGINT NOT NULL DEFAULT 0,
    "reserved_micros" BIGINT NOT NULL DEFAULT 0,
    "currency" CHAR(3) NOT NULL,
    "latency_ms" INTEGER,
    "quota_day" DATE,
    "quota_month" DATE,
    "budget_month" DATE,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),

    CONSTRAINT "ai_usage_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ai_usage_events_feature_check" CHECK (
        "feature" IN ('coach_chat', 'goal_breakdown', 'weekly_plan', 'review_summary')
    ),
    CONSTRAINT "ai_usage_events_status_check" CHECK (
        "status" IN ('reserved', 'succeeded', 'failed', 'blocked_quota', 'blocked_rate', 'blocked_budget')
    ),
    CONSTRAINT "ai_usage_events_provider_check" CHECK ("provider" ~ '^[a-z][a-z0-9-]{0,31}$'),
    CONSTRAINT "ai_usage_events_model_check" CHECK ("model" IS NULL OR char_length("model") BETWEEN 1 AND 128),
    CONSTRAINT "ai_usage_events_prompt_check" CHECK (
        ("prompt_key" IS NULL AND "prompt_version" IS NULL)
        OR (char_length("prompt_key") BETWEEN 1 AND 64 AND "prompt_version" >= 1)
    ),
    CONSTRAINT "ai_usage_events_error_code_check" CHECK ("error_code" IS NULL OR "error_code" ~ '^AI_[A-Z_]{1,40}$'),
    CONSTRAINT "ai_usage_events_tokens_check" CHECK (
        "reserved_tokens" >= 0 AND "input_tokens" >= 0 AND "output_tokens" >= 0 AND "total_tokens" >= 0
    ),
    CONSTRAINT "ai_usage_events_cost_check" CHECK ("cost_micros" >= 0 AND "reserved_micros" >= 0),
    CONSTRAINT "ai_usage_events_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
    CONSTRAINT "ai_usage_events_latency_check" CHECK ("latency_ms" IS NULL OR "latency_ms" >= 0),
    -- A reservation (and its settled outcome) names the request and the periods it counted in.
    CONSTRAINT "ai_usage_events_reservation_check" CHECK (
        "status" NOT IN ('reserved', 'succeeded', 'failed')
        OR ("request_id" IS NOT NULL AND "quota_day" IS NOT NULL AND "quota_month" IS NOT NULL
            AND "budget_month" IS NOT NULL)
    )
);

-- CreateTable
CREATE TABLE "ai_usage_counters" (
    "user_id" UUID NOT NULL,
    "period" TEXT NOT NULL,
    "period_start" DATE NOT NULL,
    "requests" INTEGER NOT NULL DEFAULT 0,
    "tokens" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_usage_counters_pkey" PRIMARY KEY ("user_id","period","period_start"),
    CONSTRAINT "ai_usage_counters_period_check" CHECK ("period" IN ('day', 'month')),
    CONSTRAINT "ai_usage_counters_values_check" CHECK ("requests" >= 0 AND "tokens" >= 0)
);

-- CreateTable
CREATE TABLE "ai_budget_counters" (
    "period_start" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "cost_micros" BIGINT NOT NULL DEFAULT 0,
    "requests" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_budget_counters_pkey" PRIMARY KEY ("period_start","currency"),
    CONSTRAINT "ai_budget_counters_month_check" CHECK (EXTRACT(DAY FROM "period_start") = 1),
    CONSTRAINT "ai_budget_counters_currency_check" CHECK ("currency" ~ '^[A-Z]{3}$'),
    CONSTRAINT "ai_budget_counters_values_check" CHECK ("cost_micros" >= 0 AND "requests" >= 0)
);

-- CreateIndex: one ledger row per user and request id (idempotency; refusals carry none).
CREATE UNIQUE INDEX "ai_usage_events_user_id_request_id_key" ON "ai_usage_events"("user_id", "request_id");

-- CreateIndex: a user's ledger, newest first (export, usage views).
CREATE INDEX "ai_usage_events_user_id_created_at_idx" ON "ai_usage_events"("user_id", "created_at");

-- AddForeignKey: deleted with the account.
ALTER TABLE "ai_usage_events" ADD CONSTRAINT "ai_usage_events_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey: deleted with the account.
ALTER TABLE "ai_usage_counters" ADD CONSTRAINT "ai_usage_counters_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
