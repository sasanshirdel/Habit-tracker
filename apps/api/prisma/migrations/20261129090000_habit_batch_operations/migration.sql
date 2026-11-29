-- P3-10 (ADR-0038): idempotency receipts of `POST /habits/from-templates` — one row per accepted
-- batch, keyed by the client's operation id, so a retried request answers the first result instead
-- of adding the habits twice. Holds ids and a request hash only (no user-entered text).
-- Additive only: one new table with its indexes and keys; no existing table is altered.
-- Rollback before real data exists: drop habit_batch_operations.
-- CreateTable
CREATE TABLE "habit_batch_operations" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "operation_id" UUID NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "habit_ids" UUID[] NOT NULL,
    "categories_created" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "habit_batch_operations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "habit_batch_operations_habit_ids_check" CHECK (cardinality("habit_ids") BETWEEN 1 AND 10),
    CONSTRAINT "habit_batch_operations_categories_created_check" CHECK ("categories_created" >= 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "habit_batch_operations_user_id_operation_id_key" ON "habit_batch_operations"("user_id", "operation_id");

-- AddForeignKey
ALTER TABLE "habit_batch_operations" ADD CONSTRAINT "habit_batch_operations_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
