-- P7-01 (ADR-0061): versioned AI prompt templates. System data, not user data: no user_id, no
-- foreign key to users, nothing a user wrote. Rows are immutable once written except the
-- `active` flag; at most one active version per key. Additive only: one new table, a trigger
-- function and its trigger; no existing data is touched.
-- Rollback before real data depends on it: drop the table ai_prompt_versions and the function
-- ai_prompt_versions_immutable.

-- CreateTable
CREATE TABLE "ai_prompt_versions" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "template" TEXT NOT NULL,
    "output_schema" TEXT,
    "model_hint" TEXT,
    "notes" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_prompt_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ai_prompt_versions_key_check" CHECK (
        char_length("key") <= 64 AND "key" ~ '^[a-z][a-z0-9]*([._-][a-z0-9]+)*$'
    ),
    CONSTRAINT "ai_prompt_versions_version_check" CHECK ("version" >= 1),
    CONSTRAINT "ai_prompt_versions_template_check" CHECK (char_length("template") BETWEEN 1 AND 20000),
    CONSTRAINT "ai_prompt_versions_output_schema_check" CHECK (
        "output_schema" IS NULL OR "output_schema" ~ '^[A-Za-z][A-Za-z0-9_-]{0,63}$'
    ),
    CONSTRAINT "ai_prompt_versions_model_hint_check" CHECK (
        "model_hint" IS NULL OR char_length("model_hint") BETWEEN 1 AND 128
    ),
    CONSTRAINT "ai_prompt_versions_notes_check" CHECK ("notes" IS NULL OR char_length("notes") <= 500)
);

-- CreateIndex: one row per key and version.
CREATE UNIQUE INDEX "ai_prompt_versions_key_version_key" ON "ai_prompt_versions"("key", "version");

-- CreateIndex: at most one active version per key (SQL only — Prisma cannot declare a partial index).
CREATE UNIQUE INDEX "ai_prompt_versions_one_active_per_key" ON "ai_prompt_versions"("key") WHERE "active";

-- Immutability: a stored version never changes; only `active` may be switched.
CREATE FUNCTION "ai_prompt_versions_immutable"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."key" IS DISTINCT FROM OLD."key"
     OR NEW."version" IS DISTINCT FROM OLD."version"
     OR NEW."template" IS DISTINCT FROM OLD."template"
     OR NEW."output_schema" IS DISTINCT FROM OLD."output_schema"
     OR NEW."model_hint" IS DISTINCT FROM OLD."model_hint"
     OR NEW."notes" IS DISTINCT FROM OLD."notes"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'ai_prompt_versions rows are immutable; create a new version instead'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "ai_prompt_versions_no_edit"
  BEFORE UPDATE ON "ai_prompt_versions"
  FOR EACH ROW EXECUTE FUNCTION "ai_prompt_versions_immutable"();
