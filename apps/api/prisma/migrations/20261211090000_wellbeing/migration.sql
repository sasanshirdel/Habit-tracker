-- P5-05 (ADR-0053): optional wellbeing check-ins (mood, energy, stress). Additive only: two new
-- tables; no existing data is touched, no extension is added.
-- Rollback before real data depends on it: drop mood_records, wellbeing_settings.

-- CreateTable
CREATE TABLE "wellbeing_settings" (
    "user_id" UUID NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "consented_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "wellbeing_settings_pkey" PRIMARY KEY ("user_id"),
    CONSTRAINT "wellbeing_settings_consent_check" CHECK (NOT "enabled" OR "consented_at" IS NOT NULL)
);

-- CreateTable
CREATE TABLE "mood_records" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "recorded_at" TIMESTAMPTZ(3) NOT NULL,
    "local_date" DATE NOT NULL,
    "mood" SMALLINT,
    "energy" SMALLINT,
    "stress" SMALLINT,
    "note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "mood_records_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "mood_records_mood_check" CHECK ("mood" BETWEEN 1 AND 5),
    CONSTRAINT "mood_records_energy_check" CHECK ("energy" BETWEEN 1 AND 5),
    CONSTRAINT "mood_records_stress_check" CHECK ("stress" BETWEEN 1 AND 5),
    CONSTRAINT "mood_records_any_metric_check" CHECK ("mood" IS NOT NULL OR "energy" IS NOT NULL OR "stress" IS NOT NULL),
    CONSTRAINT "mood_records_note_check" CHECK ("note" IS NULL OR char_length("note") BETWEEN 1 AND 500)
);

-- CreateIndex
CREATE INDEX "mood_records_user_id_local_date_recorded_at_id_idx" ON "mood_records"("user_id", "local_date" DESC, "recorded_at" DESC, "id" DESC);

-- AddForeignKey
ALTER TABLE "wellbeing_settings" ADD CONSTRAINT "wellbeing_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mood_records" ADD CONSTRAINT "mood_records_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
