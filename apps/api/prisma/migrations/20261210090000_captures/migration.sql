-- P5-04 (ADR-0052): quick capture inbox. Additive only: one new table and two enums; no existing
-- data is touched, no extension is added.
-- Rollback before real data depends on it: drop captures, capture_kind, capture_status.

-- CreateEnum
CREATE TYPE "capture_status" AS ENUM ('inbox', 'converted', 'discarded');

-- CreateEnum
CREATE TYPE "capture_kind" AS ENUM ('task', 'journal');

-- CreateTable
CREATE TABLE "captures" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "status" "capture_status" NOT NULL DEFAULT 'inbox',
    "converted_kind" "capture_kind",
    "converted_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "captures_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "captures_text_check" CHECK (char_length("text") BETWEEN 1 AND 2000),
    CONSTRAINT "captures_converted_check" CHECK (("status" = 'converted') = ("converted_kind" IS NOT NULL) AND ("converted_kind" IS NULL) = ("converted_id" IS NULL)),
    CONSTRAINT "captures_version_check" CHECK ("version" >= 1)
);

-- CreateIndex
CREATE INDEX "captures_user_id_status_created_at_id_idx" ON "captures"("user_id", "status", "created_at" DESC, "id" DESC);

-- AddForeignKey
ALTER TABLE "captures" ADD CONSTRAINT "captures_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
