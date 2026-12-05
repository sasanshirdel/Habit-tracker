-- P9-09 (#85, ADR-0081): coupons with limits and audit.
--
-- `coupons`: system data (no user_id, not exported). The code is stored normalised (upper-case
-- ASCII letters and digits, see `normalizeCouponCode`), so the unique index makes codes
-- case-insensitively unique. A coupon is a percentage (1–100; the service refuses 100 until the
-- owner decides, ROADMAP #71) or a fixed amount per currency (IRR in rials, USD in cents).
-- `claimed_count` counts the redemptions that hold a place (reserved + redeemed); the triggers on
-- `coupon_redemptions` keep it, and its CHECK against `max_redemptions` makes over-redemption
-- impossible whatever the caller does.
--
-- `coupon_redemptions`: one row per checkout that uses a coupon, keyed by the payment's
-- idempotency key (unique: one coupon per payment). Direct user FK, ON DELETE CASCADE; exported
-- in the `billing` section. `user_slot` (1..per_user_limit) is unique per (coupon, user) among
-- rows that are not released, so a user can never hold more places than the per-user limit.
-- Status moves only reserved → redeemed or reserved → released.
--
-- `coupon_audit_events`: append-only log of every admin action on coupons (create, deactivate),
-- with the operator named by the CLI. System data, not exported.
--
-- Rollback before real data depends on it: DROP TABLE "coupon_audit_events",
-- "coupon_redemptions", "coupons" and the three functions.

CREATE TABLE "coupons" (
    "id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "percent_off" INTEGER,
    "amount_off_irr" BIGINT,
    "amount_off_usd" BIGINT,
    "plan_keys" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "intervals" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "valid_from" DATE,
    "valid_until" DATE,
    "max_redemptions" INTEGER,
    "per_user_limit" INTEGER NOT NULL DEFAULT 1,
    "first_time_only" BOOLEAN NOT NULL DEFAULT false,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "claimed_count" INTEGER NOT NULL DEFAULT 0,
    "description" TEXT,
    "created_by" TEXT NOT NULL,
    "deactivated_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "coupons_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "coupons_code_check" CHECK ("code" ~ '^[A-Z0-9]{4,32}$'),
    CONSTRAINT "coupons_kind_check" CHECK (
        ("kind" = 'percent' AND "percent_off" BETWEEN 1 AND 100
            AND "amount_off_irr" IS NULL AND "amount_off_usd" IS NULL)
        OR ("kind" = 'fixed' AND "percent_off" IS NULL
            AND ("amount_off_irr" IS NOT NULL OR "amount_off_usd" IS NOT NULL))),
    CONSTRAINT "coupons_amount_irr_check" CHECK ("amount_off_irr" IS NULL OR ("amount_off_irr" > 0 AND "amount_off_irr" % 10 = 0)),
    CONSTRAINT "coupons_amount_usd_check" CHECK ("amount_off_usd" IS NULL OR "amount_off_usd" > 0),
    CONSTRAINT "coupons_plan_keys_check" CHECK (cardinality("plan_keys") <= 16),
    CONSTRAINT "coupons_intervals_check" CHECK ("intervals" <@ ARRAY['month', 'year', 'lifetime']::TEXT[]),
    CONSTRAINT "coupons_validity_check" CHECK ("valid_from" IS NULL OR "valid_until" IS NULL OR "valid_until" >= "valid_from"),
    CONSTRAINT "coupons_max_redemptions_check" CHECK ("max_redemptions" IS NULL OR "max_redemptions" BETWEEN 1 AND 1000000),
    CONSTRAINT "coupons_per_user_limit_check" CHECK ("per_user_limit" BETWEEN 1 AND 100),
    CONSTRAINT "coupons_claimed_count_check" CHECK ("claimed_count" >= 0 AND ("max_redemptions" IS NULL OR "claimed_count" <= "max_redemptions")),
    CONSTRAINT "coupons_description_check" CHECK ("description" IS NULL OR char_length("description") BETWEEN 1 AND 200),
    CONSTRAINT "coupons_created_by_check" CHECK (char_length("created_by") BETWEEN 1 AND 120),
    CONSTRAINT "coupons_deactivated_check" CHECK ("active" = ("deactivated_at" IS NULL))
);

CREATE UNIQUE INDEX "coupons_code_key" ON "coupons"("code");

CREATE TABLE "coupon_redemptions" (
    "id" UUID NOT NULL,
    "coupon_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "payment_id" UUID,
    "idempotency_key" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'reserved',
    "user_slot" INTEGER NOT NULL,
    "plan_key" TEXT NOT NULL,
    "interval" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "price_minor" BIGINT NOT NULL,
    "discount_minor" BIGINT NOT NULL,
    "amount_minor" BIGINT NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "redeemed_at" TIMESTAMPTZ(3),
    "released_at" TIMESTAMPTZ(3),
    "release_reason" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "coupon_redemptions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "coupon_redemptions_key_check" CHECK (char_length("idempotency_key") BETWEEN 1 AND 200),
    CONSTRAINT "coupon_redemptions_status_check" CHECK (
        ("status" = 'reserved' AND "redeemed_at" IS NULL AND "released_at" IS NULL)
        OR ("status" = 'redeemed' AND "redeemed_at" IS NOT NULL AND "released_at" IS NULL)
        OR ("status" = 'released' AND "redeemed_at" IS NULL AND "released_at" IS NOT NULL)),
    CONSTRAINT "coupon_redemptions_reason_check" CHECK (
        ("status" = 'released') = ("release_reason" IS NOT NULL)
        AND ("release_reason" IS NULL OR "release_reason" IN ('payment_failed', 'expired', 'canceled'))),
    CONSTRAINT "coupon_redemptions_user_slot_check" CHECK ("user_slot" BETWEEN 1 AND 100),
    CONSTRAINT "coupon_redemptions_plan_key_check" CHECK ("plan_key" ~ '^[a-z][a-z0-9_]{1,31}$'),
    CONSTRAINT "coupon_redemptions_interval_check" CHECK ("interval" IN ('month', 'year', 'lifetime')),
    CONSTRAINT "coupon_redemptions_currency_check" CHECK ("currency" IN ('IRR', 'USD')),
    CONSTRAINT "coupon_redemptions_amounts_check" CHECK (
        "price_minor" >= 0 AND "discount_minor" >= 0 AND "discount_minor" <= "price_minor"
        AND "amount_minor" = "price_minor" - "discount_minor")
);

CREATE UNIQUE INDEX "coupon_redemptions_idempotency_key_key" ON "coupon_redemptions"("idempotency_key");
CREATE UNIQUE INDEX "coupon_redemptions_payment_id_key" ON "coupon_redemptions"("payment_id");
-- A user holds at most `per_user_limit` places of a coupon: one slot each, unique while held.
CREATE UNIQUE INDEX "coupon_redemptions_user_slot_key" ON "coupon_redemptions"("coupon_id", "user_id", "user_slot")
    WHERE "status" <> 'released';
CREATE INDEX "coupon_redemptions_user_id_idx" ON "coupon_redemptions"("user_id");
CREATE INDEX "coupon_redemptions_coupon_id_idx" ON "coupon_redemptions"("coupon_id");
CREATE INDEX "coupon_redemptions_reserved_expiry_idx" ON "coupon_redemptions"("expires_at")
    WHERE "status" = 'reserved';

ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_coupon_id_fkey"
    FOREIGN KEY ("coupon_id") REFERENCES "coupons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "coupon_redemptions_payment_id_fkey"
    FOREIGN KEY ("payment_id") REFERENCES "payments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "coupon_audit_events" (
    "id" UUID NOT NULL,
    "coupon_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "details" JSONB NOT NULL DEFAULT '{}',
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "coupon_audit_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "coupon_audit_events_action_check" CHECK ("action" IN ('created', 'deactivated')),
    CONSTRAINT "coupon_audit_events_actor_check" CHECK (char_length("actor") BETWEEN 1 AND 120)
);

CREATE INDEX "coupon_audit_events_coupon_id_occurred_at_idx" ON "coupon_audit_events"("coupon_id", "occurred_at");

ALTER TABLE "coupon_audit_events" ADD CONSTRAINT "coupon_audit_events_coupon_id_fkey"
    FOREIGN KEY ("coupon_id") REFERENCES "coupons"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Places: a new held redemption takes one (the CHECK on `claimed_count` refuses one too many),
-- a release gives it back, and deleting a still-reserved row (account purge) gives it back. A
-- redeemed row deleted with its account keeps its place: the coupon was used.
CREATE FUNCTION "coupon_redemptions_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  lim INTEGER;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."status" <> 'reserved' THEN
      RAISE EXCEPTION 'coupon redemption must start reserved' USING ERRCODE = 'check_violation';
    END IF;
    SELECT "per_user_limit" INTO lim FROM "coupons" WHERE "id" = NEW."coupon_id";
    IF NEW."user_slot" > lim THEN
      RAISE EXCEPTION 'coupon per-user limit' USING ERRCODE = 'check_violation';
    END IF;
    UPDATE "coupons" SET "claimed_count" = "claimed_count" + 1 WHERE "id" = NEW."coupon_id";
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW."coupon_id" <> OLD."coupon_id" OR NEW."user_id" <> OLD."user_id"
       OR NEW."idempotency_key" <> OLD."idempotency_key" OR NEW."user_slot" <> OLD."user_slot"
       OR NEW."price_minor" <> OLD."price_minor" OR NEW."discount_minor" <> OLD."discount_minor"
       OR NEW."amount_minor" <> OLD."amount_minor" OR NEW."currency" <> OLD."currency" THEN
      RAISE EXCEPTION 'coupon redemption is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."status" <> OLD."status" THEN
      IF OLD."status" <> 'reserved' THEN
        RAISE EXCEPTION 'coupon redemption % is final', OLD."status" USING ERRCODE = 'check_violation';
      END IF;
      IF NEW."status" = 'released' THEN
        UPDATE "coupons" SET "claimed_count" = "claimed_count" - 1 WHERE "id" = OLD."coupon_id";
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  -- DELETE
  IF OLD."status" = 'reserved' THEN
    UPDATE "coupons" SET "claimed_count" = "claimed_count" - 1 WHERE "id" = OLD."coupon_id";
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER "coupon_redemptions_guard_write"
    BEFORE INSERT OR UPDATE ON "coupon_redemptions"
    FOR EACH ROW EXECUTE FUNCTION "coupon_redemptions_guard"();
CREATE TRIGGER "coupon_redemptions_guard_delete"
    AFTER DELETE ON "coupon_redemptions"
    FOR EACH ROW EXECUTE FUNCTION "coupon_redemptions_guard"();

-- Coupons are never deleted (deactivate instead) and a coupon's terms never change once created:
-- only `active` / `deactivated_at` (deactivation), `claimed_count` (the trigger above) and
-- `updated_at` may change.
CREATE FUNCTION "coupons_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'coupons are never deleted; deactivate instead' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."code" <> OLD."code" OR NEW."kind" <> OLD."kind"
     OR NEW."percent_off" IS DISTINCT FROM OLD."percent_off"
     OR NEW."amount_off_irr" IS DISTINCT FROM OLD."amount_off_irr"
     OR NEW."amount_off_usd" IS DISTINCT FROM OLD."amount_off_usd"
     OR NEW."plan_keys" <> OLD."plan_keys" OR NEW."intervals" <> OLD."intervals"
     OR NEW."valid_from" IS DISTINCT FROM OLD."valid_from"
     OR NEW."valid_until" IS DISTINCT FROM OLD."valid_until"
     OR NEW."max_redemptions" IS DISTINCT FROM OLD."max_redemptions"
     OR NEW."per_user_limit" <> OLD."per_user_limit"
     OR NEW."first_time_only" <> OLD."first_time_only"
     OR NEW."created_by" <> OLD."created_by" OR NEW."created_at" <> OLD."created_at" THEN
    RAISE EXCEPTION 'coupon terms are immutable' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."active" AND NOT OLD."active" THEN
    RAISE EXCEPTION 'a deactivated coupon stays deactivated' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "coupons_guard_write"
    BEFORE UPDATE OR DELETE ON "coupons"
    FOR EACH ROW EXECUTE FUNCTION "coupons_guard"();

CREATE FUNCTION "coupon_audit_events_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'coupon_audit_events is append-only' USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER "coupon_audit_events_append_only"
    BEFORE UPDATE OR DELETE ON "coupon_audit_events"
    FOR EACH ROW EXECUTE FUNCTION "coupon_audit_events_append_only"();
