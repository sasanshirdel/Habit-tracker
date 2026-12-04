-- P8-05 (ADR-0071): Web Push subscriptions. One row per browser subscription (unique endpoint), owned
-- by a user and bound to the session that created it (both cascade: account deletion and the session
-- retention clean-up remove it). `endpoint`, `p256dh` and `auth` are sensitive (capability URL and
-- encryption keys): never logged, and the data export carries metadata only.
-- Additive only: one new table; no existing data is changed.
-- Rollback before real data depends on it: drop the table.

-- CreateTable
CREATE TABLE "push_subscriptions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "client_browser" "client_browser" NOT NULL DEFAULT 'unknown',
    "client_os" "client_os" NOT NULL DEFAULT 'unknown',
    "client_device" "client_device" NOT NULL DEFAULT 'unknown',
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "last_success_at" TIMESTAMPTZ(3),
    "failure_count" INTEGER NOT NULL DEFAULT 0,
    "disabled_at" TIMESTAMPTZ(3),

    CONSTRAINT "push_subscriptions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "push_subscriptions_endpoint_check" CHECK (char_length("endpoint") BETWEEN 1 AND 1024 AND "endpoint" ~ '^https?://'),
    CONSTRAINT "push_subscriptions_p256dh_check" CHECK ("p256dh" ~ '^[A-Za-z0-9_-]{87}$'),
    CONSTRAINT "push_subscriptions_auth_check" CHECK ("auth" ~ '^[A-Za-z0-9_-]{22}$'),
    CONSTRAINT "push_subscriptions_failure_count_check" CHECK ("failure_count" >= 0)
);

-- CreateIndex
CREATE UNIQUE INDEX "push_subscriptions_endpoint_key" ON "push_subscriptions"("endpoint");

-- CreateIndex
CREATE INDEX "push_subscriptions_user_id_idx" ON "push_subscriptions"("user_id");

-- CreateIndex
CREATE INDEX "push_subscriptions_session_id_idx" ON "push_subscriptions"("session_id");

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "user_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
