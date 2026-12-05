-- P9-06 (#82, ADR-0080): Stripe adapter (test mode). Stripe events name a payment by several ids
-- (checkout session, invoice, payment intent) and renewals / subscription events name only the
-- provider subscription, so we keep:
--
-- `payment_subscriptions`: provider subscription (`sub_…`) → user, the initial payment, the plan,
-- the recurring amount (renewals must match it), our view of its status and paid-through date,
-- and the `created` time of the newest event applied (older subscription events are stale —
-- Stripe does not deliver in order). Direct user FK, ON DELETE CASCADE; exported in the `billing`
-- section. No card data.
--
-- `payment_ref_aliases`: other provider ids of a `payments` row, unique per provider. Direct user
-- FK and payment FK, ON DELETE CASCADE; not exported (a lookup index of `payments`).
--
-- `payment_webhook_events` gains the event context a subscription provider sends (subscription
-- and customer ids, our idempotency key echoed back in metadata, related ids, the period end) and
-- three kinds: `subscription.resumed`, `subscription.ended` and `event.ignored` (a verified event
-- we deliberately do not act on, stored as `ignored`). Still no body, still not exported.
--
-- Rollback before real data depends on it: DROP TABLE "payment_ref_aliases",
-- "payment_subscriptions"; drop the five columns; restore the previous kind CHECK.

CREATE TABLE "payment_subscriptions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "subscription_ref" TEXT NOT NULL,
    "customer_ref" TEXT,
    "initial_payment_id" UUID,
    "plan_key" TEXT,
    "amount_minor" BIGINT NOT NULL,
    "currency" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'active',
    "current_period_end" TIMESTAMPTZ(3),
    "last_event_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "payment_subscriptions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payment_subscriptions_provider_check" CHECK ("provider" ~ '^[a-z][a-z0-9_-]{0,31}$'),
    CONSTRAINT "payment_subscriptions_ref_check" CHECK (char_length("subscription_ref") BETWEEN 1 AND 256),
    CONSTRAINT "payment_subscriptions_customer_check" CHECK ("customer_ref" IS NULL OR char_length("customer_ref") BETWEEN 1 AND 256),
    CONSTRAINT "payment_subscriptions_amount_check" CHECK ("amount_minor" >= 0),
    CONSTRAINT "payment_subscriptions_currency_check" CHECK ("currency" IN ('IRR', 'USD')),
    CONSTRAINT "payment_subscriptions_status_check" CHECK ("status" IN ('active', 'cancel_scheduled', 'ended'))
);

CREATE UNIQUE INDEX "payment_subscriptions_provider_subscription_ref_key"
    ON "payment_subscriptions"("provider", "subscription_ref");
CREATE INDEX "payment_subscriptions_user_id_idx" ON "payment_subscriptions"("user_id");
CREATE INDEX "payment_subscriptions_initial_payment_id_idx" ON "payment_subscriptions"("initial_payment_id");

ALTER TABLE "payment_subscriptions" ADD CONSTRAINT "payment_subscriptions_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payment_subscriptions" ADD CONSTRAINT "payment_subscriptions_initial_payment_id_fkey"
    FOREIGN KEY ("initial_payment_id") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "payment_ref_aliases" (
    "id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "ref" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_ref_aliases_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payment_ref_aliases_provider_check" CHECK ("provider" ~ '^[a-z][a-z0-9_-]{0,31}$'),
    CONSTRAINT "payment_ref_aliases_ref_check" CHECK (char_length("ref") BETWEEN 1 AND 256)
);

CREATE UNIQUE INDEX "payment_ref_aliases_provider_ref_key" ON "payment_ref_aliases"("provider", "ref");
CREATE INDEX "payment_ref_aliases_payment_id_idx" ON "payment_ref_aliases"("payment_id");
CREATE INDEX "payment_ref_aliases_user_id_idx" ON "payment_ref_aliases"("user_id");

ALTER TABLE "payment_ref_aliases" ADD CONSTRAINT "payment_ref_aliases_payment_id_fkey"
    FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payment_ref_aliases" ADD CONSTRAINT "payment_ref_aliases_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "payment_webhook_events"
    ADD COLUMN "subscription_ref" TEXT,
    ADD COLUMN "customer_ref" TEXT,
    ADD COLUMN "payment_key" TEXT,
    ADD COLUMN "related_refs" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    ADD COLUMN "period_ends_at" TIMESTAMPTZ(3),
    ADD CONSTRAINT "payment_webhook_events_subscription_ref_check"
        CHECK ("subscription_ref" IS NULL OR char_length("subscription_ref") BETWEEN 1 AND 256),
    ADD CONSTRAINT "payment_webhook_events_customer_ref_check"
        CHECK ("customer_ref" IS NULL OR char_length("customer_ref") BETWEEN 1 AND 256),
    ADD CONSTRAINT "payment_webhook_events_payment_key_check"
        CHECK ("payment_key" IS NULL OR char_length("payment_key") BETWEEN 8 AND 128),
    ADD CONSTRAINT "payment_webhook_events_related_refs_check"
        CHECK (cardinality("related_refs") <= 8);

ALTER TABLE "payment_webhook_events" DROP CONSTRAINT "payment_webhook_events_kind_check";
ALTER TABLE "payment_webhook_events" ADD CONSTRAINT "payment_webhook_events_kind_check" CHECK ("kind" IN (
    'payment.succeeded', 'payment.declined', 'payment.pending', 'payment.canceled',
    'payment.refunded', 'subscription.renewed', 'subscription.renewal_failed',
    'subscription.canceled', 'subscription.resumed', 'subscription.ended', 'event.ignored'
));
