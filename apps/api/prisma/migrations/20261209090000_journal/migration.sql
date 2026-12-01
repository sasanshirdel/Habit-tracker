-- P5-03 (ADR-0051): journal entries, tags and search. Additive only: three new tables; no
-- existing data is touched, no extension is added.
-- Rollback before real data depends on it: drop journal_entry_tags, journal_tags, journal_entries.

-- CreateTable
CREATE TABLE "journal_entries" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "entry_date" DATE NOT NULL,
    "title" TEXT,
    "body" TEXT NOT NULL DEFAULT '',
    "mood" SMALLINT,
    "search_text" TEXT NOT NULL DEFAULT '',
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "journal_entries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "journal_entries_title_check" CHECK ("title" IS NULL OR char_length("title") BETWEEN 1 AND 200),
    CONSTRAINT "journal_entries_body_check" CHECK (char_length("body") <= 20000),
    CONSTRAINT "journal_entries_mood_check" CHECK ("mood" IS NULL OR "mood" BETWEEN 1 AND 5),
    CONSTRAINT "journal_entries_version_check" CHECK ("version" >= 1)
);

-- CreateTable
CREATE TABLE "journal_tags" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "name_key" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "journal_tags_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "journal_tags_name_check" CHECK (char_length("name") BETWEEN 1 AND 40),
    CONSTRAINT "journal_tags_name_key_check" CHECK (char_length("name_key") BETWEEN 1 AND 80)
);

-- CreateTable
CREATE TABLE "journal_entry_tags" (
    "entry_id" UUID NOT NULL,
    "tag_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "journal_entry_tags_pkey" PRIMARY KEY ("entry_id","tag_id")
);

-- CreateIndex
CREATE INDEX "journal_entries_user_id_entry_date_created_at_id_idx" ON "journal_entries"("user_id", "entry_date" DESC, "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "journal_entries_id_user_id_key" ON "journal_entries"("id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "journal_tags_id_user_id_key" ON "journal_tags"("id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "journal_tags_user_id_name_key_key" ON "journal_tags"("user_id", "name_key");

-- CreateIndex
CREATE INDEX "journal_entry_tags_tag_id_user_id_idx" ON "journal_entry_tags"("tag_id", "user_id");

-- CreateIndex
CREATE INDEX "journal_entry_tags_entry_id_user_id_idx" ON "journal_entry_tags"("entry_id", "user_id");

-- AddForeignKey
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "journal_tags" ADD CONSTRAINT "journal_tags_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "journal_entry_tags" ADD CONSTRAINT "journal_entry_tags_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "journal_entry_tags" ADD CONSTRAINT "journal_entry_tags_entry_id_user_id_fkey" FOREIGN KEY ("entry_id", "user_id") REFERENCES "journal_entries"("id", "user_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE "journal_entry_tags" ADD CONSTRAINT "journal_entry_tags_tag_id_user_id_fkey" FOREIGN KEY ("tag_id", "user_id") REFERENCES "journal_tags"("id", "user_id") ON DELETE CASCADE ON UPDATE NO ACTION;

-- CreateIndex: full-text search over the app-normalised tokens (ADR-0051). The tokens are split on
-- spaces and turned into a tsvector directly (no text-search parser or dictionary, so the database
-- locale cannot change what matches); queries use prefix tsqueries ('token':* & ...). SQL only:
-- Prisma cannot declare an expression index, and `migrate diff` ignores it.
CREATE INDEX "journal_entries_search_idx" ON "journal_entries" USING GIN (array_to_tsvector(array_remove(string_to_array("search_text", ' '), '')));
