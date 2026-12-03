-- P8-04 (ADR-0070): notification infrastructure. `notifications` holds each user's notifications as
-- message keys + parameters (never rendered text) with an optional per-user dedupe key and an expiry;
-- `notification_preferences` one row per (user, category, channel) the user chose (missing = default);
-- `notification_settings` quiet hours (minutes after local midnight, read in the profile time zone);
-- `notification_deliveries` one row per (notification, channel) attempt.
-- Additive only: four new tables; no existing data is changed. Every table has a direct user_id that
-- cascades from users (account deletion); all four are in the data export (`notifications` section).
-- Rollback before real data depends on it: drop the four tables.

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "title_key" TEXT NOT NULL,
    "body_key" TEXT,
    "params" JSONB NOT NULL DEFAULT '{}',
    "link" TEXT,
    "dedupe_key" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "read_at" TIMESTAMPTZ(3),
    "dismissed_at" TIMESTAMPTZ(3),
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notifications_category_check" CHECK ("category" IN ('habits', 'tasks', 'goals', 'focus', 'milestones', 'inactivity', 'reports')),
    CONSTRAINT "notifications_params_check" CHECK (jsonb_typeof("params") = 'object'),
    CONSTRAINT "notifications_link_check" CHECK ("link" IS NULL OR "link" ~ '^/[A-Za-z0-9_/-]*$'),
    CONSTRAINT "notifications_expiry_check" CHECK ("expires_at" > "created_at")
);

-- CreateTable
CREATE TABLE "notification_preferences" (
    "user_id" UUID NOT NULL,
    "category" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "notification_preferences_pkey" PRIMARY KEY ("user_id","category","channel"),
    CONSTRAINT "notification_preferences_category_check" CHECK ("category" IN ('habits', 'tasks', 'goals', 'focus', 'milestones', 'inactivity', 'reports')),
    CONSTRAINT "notification_preferences_channel_check" CHECK ("channel" IN ('in_app', 'push', 'email'))
);

-- CreateTable
CREATE TABLE "notification_settings" (
    "user_id" UUID NOT NULL,
    "quiet_hours_enabled" BOOLEAN NOT NULL DEFAULT false,
    "quiet_start_minute" INTEGER NOT NULL DEFAULT 1320,
    "quiet_end_minute" INTEGER NOT NULL DEFAULT 420,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "notification_settings_pkey" PRIMARY KEY ("user_id"),
    CONSTRAINT "notification_settings_start_check" CHECK ("quiet_start_minute" BETWEEN 0 AND 1439),
    CONSTRAINT "notification_settings_end_check" CHECK ("quiet_end_minute" BETWEEN 0 AND 1439),
    CONSTRAINT "notification_settings_window_check" CHECK ("quiet_start_minute" <> "quiet_end_minute")
);

-- CreateTable
CREATE TABLE "notification_deliveries" (
    "id" UUID NOT NULL,
    "notification_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "channel" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "reason" TEXT,
    "scheduled_for" TIMESTAMPTZ(3) NOT NULL,
    "attempted_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_deliveries_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notification_deliveries_channel_check" CHECK ("channel" IN ('in_app', 'push', 'email')),
    CONSTRAINT "notification_deliveries_status_check" CHECK ("status" IN ('queued', 'delivered', 'skipped', 'failed'))
);

-- CreateIndex
CREATE INDEX "notifications_user_id_created_at_id_idx" ON "notifications"("user_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "notifications_expires_at_idx" ON "notifications"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "notifications_user_id_dedupe_key_key" ON "notifications"("user_id", "dedupe_key");

-- CreateIndex
CREATE INDEX "notification_deliveries_user_id_idx" ON "notification_deliveries"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "notification_deliveries_notification_id_channel_key" ON "notification_deliveries"("notification_id", "channel");

-- AddForeignKey
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_preferences" ADD CONSTRAINT "notification_preferences_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_settings" ADD CONSTRAINT "notification_settings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_notification_id_fkey" FOREIGN KEY ("notification_id") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
