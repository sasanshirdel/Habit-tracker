-- P7-04 (ADR-0064): controlled AI tools. One row per tool call the AI coach makes: write tools are
-- proposals the user confirms or rejects before anything changes; read-only tools are recorded as
-- executed. Additive only: one new table; no existing data is changed. It has a direct user_id that
-- cascades from users (account deletion) and is in the data export (section `ai`, `toolActions`).
-- Rollback before real data depends on it: drop ai_tool_actions.

-- CreateTable
CREATE TABLE "ai_tool_actions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "conversation_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "tool_name" TEXT NOT NULL,
    "risk" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "preview_en" TEXT NOT NULL,
    "preview_fa" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "idempotency_key" TEXT NOT NULL,
    "result_type" TEXT,
    "result_id" UUID,
    "error_code" TEXT,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "decided_at" TIMESTAMPTZ(3),
    "executed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "ai_tool_actions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ai_tool_actions_tool_name_check" CHECK ("tool_name" ~ '^[a-z][a-z0-9_]{0,63}$'),
    CONSTRAINT "ai_tool_actions_risk_check" CHECK ("risk" IN ('read', 'write')),
    CONSTRAINT "ai_tool_actions_status_check" CHECK (
        "status" IN ('proposed', 'confirmed', 'executed', 'failed', 'rejected', 'expired')
    ),
    CONSTRAINT "ai_tool_actions_preview_check" CHECK (
        char_length("preview_en") BETWEEN 1 AND 300 AND char_length("preview_fa") BETWEEN 1 AND 300
    ),
    CONSTRAINT "ai_tool_actions_key_check" CHECK (char_length("idempotency_key") BETWEEN 1 AND 80),
    CONSTRAINT "ai_tool_actions_result_check" CHECK (("result_type" IS NULL) = ("result_id" IS NULL))
);

-- CreateIndex
CREATE INDEX "ai_tool_actions_user_id_status_created_at_idx" ON "ai_tool_actions"("user_id", "status", "created_at" DESC);

-- CreateIndex
CREATE INDEX "ai_tool_actions_conversation_id_idx" ON "ai_tool_actions"("conversation_id");

-- CreateIndex
CREATE INDEX "ai_tool_actions_message_id_idx" ON "ai_tool_actions"("message_id");

-- CreateIndex
CREATE UNIQUE INDEX "ai_tool_actions_user_id_idempotency_key_key" ON "ai_tool_actions"("user_id", "idempotency_key");

-- AddForeignKey
ALTER TABLE "ai_tool_actions" ADD CONSTRAINT "ai_tool_actions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_tool_actions" ADD CONSTRAINT "ai_tool_actions_conversation_id_fkey" FOREIGN KEY ("conversation_id") REFERENCES "ai_conversations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ai_tool_actions" ADD CONSTRAINT "ai_tool_actions_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "ai_messages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
