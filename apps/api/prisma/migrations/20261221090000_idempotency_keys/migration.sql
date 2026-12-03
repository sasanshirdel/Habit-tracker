-- P8-03 (ADR-0069): server-side idempotency for the writes the offline queue replays. One row per
-- (user, operation id) a client sent in `X-Operation-Id` / `Idempotency-Key` on an allow-listed
-- route: the request's fingerprint and, once it finished, the response to replay. Rows expire after
-- 7 days and are deleted by an hourly worker job; they never hold a secret (responses of the
-- allow-listed routes are the user's own habit, task and capture data).
-- Additive only: one new table; no existing data is changed. Direct user_id that cascades from
-- users (account deletion); left out of the data export (a technical replay cache, see ADR-0069).
-- Rollback before real data depends on it: drop idempotency_keys.

-- CreateTable
CREATE TABLE "idempotency_keys" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "route" TEXT NOT NULL,
    "request_hash" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "response_status" INTEGER,
    "response_body" JSONB,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(3),
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "idempotency_keys_status_check" CHECK ("status" IN ('in_progress', 'completed')),
    CONSTRAINT "idempotency_keys_key_check" CHECK ("key" ~ '^[A-Za-z0-9_-]{8,128}$'),
    CONSTRAINT "idempotency_keys_hash_check" CHECK ("request_hash" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "idempotency_keys_completed_check" CHECK (
        ("status" = 'in_progress' AND "response_status" IS NULL AND "completed_at" IS NULL)
        OR ("status" = 'completed' AND "response_status" IS NOT NULL AND "completed_at" IS NOT NULL)
    )
);

-- CreateIndex
CREATE UNIQUE INDEX "idempotency_keys_user_id_key_key" ON "idempotency_keys"("user_id", "key");

-- CreateIndex
CREATE INDEX "idempotency_keys_expires_at_idx" ON "idempotency_keys"("expires_at");

-- AddForeignKey
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
