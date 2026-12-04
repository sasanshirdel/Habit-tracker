-- Backlog P9-01 (#77), ADR-0074: plans, plan versions, prices and entitlements, and the user's
-- plan assignment. No payment provider, no checkout, no charging (ROADMAP decision #64).
--
-- The catalog (plans, plan_versions, plan_entitlements, plan_prices) is system data: not per
-- user, not exported. A published version is immutable (triggers below): a change to a plan is a
-- new version, so users assigned to an older version keep exactly what they had.
-- user_plan_assignments is per user: direct FK with ON DELETE CASCADE, exported (`billing`).
-- No assignment means the current published version of the `free` plan.
--
-- Rollback before real data depends on it: drop the five tables and the functions
-- plan_versions_guard, plan_version_children_guard and user_plan_assignments_guard.

CREATE TABLE "plans" (
    "id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "names" JSONB NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "plans_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "plans_key_check" CHECK ("key" ~ '^[a-z][a-z0-9_]{1,31}$'),
    CONSTRAINT "plans_names_check" CHECK (
        jsonb_typeof("names") = 'object'
        AND jsonb_typeof("names" -> 'en') = 'string'
        AND jsonb_typeof("names" -> 'fa') = 'string'
        AND char_length("names" ->> 'en') BETWEEN 1 AND 60
        AND char_length("names" ->> 'fa') BETWEEN 1 AND 60
    )
);

CREATE UNIQUE INDEX "plans_key_key" ON "plans"("key");

CREATE TABLE "plan_versions" (
    "id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "notes" TEXT,
    "published_at" TIMESTAMPTZ(3),
    "retired_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plan_versions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "plan_versions_version_check" CHECK ("version" >= 1),
    CONSTRAINT "plan_versions_notes_check" CHECK ("notes" IS NULL OR char_length("notes") <= 500),
    CONSTRAINT "plan_versions_status_check" CHECK (
        ("status" = 'draft' AND "published_at" IS NULL AND "retired_at" IS NULL)
        OR ("status" = 'published' AND "published_at" IS NOT NULL AND "retired_at" IS NULL)
        OR ("status" = 'retired' AND "published_at" IS NOT NULL AND "retired_at" IS NOT NULL)
    )
);

CREATE UNIQUE INDEX "plan_versions_plan_id_version_key" ON "plan_versions"("plan_id", "version");

-- At most one published (current) version per plan.
CREATE UNIQUE INDEX "plan_versions_one_published_per_plan" ON "plan_versions"("plan_id")
    WHERE "status" = 'published';

ALTER TABLE "plan_versions" ADD CONSTRAINT "plan_versions_plan_id_fkey"
    FOREIGN KEY ("plan_id") REFERENCES "plans"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "plan_entitlements" (
    "id" UUID NOT NULL,
    "plan_version_id" UUID NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "bool_value" BOOLEAN,
    "limit_value" BIGINT,

    CONSTRAINT "plan_entitlements_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "plan_entitlements_key_check" CHECK (
        char_length("key") <= 64 AND "key" ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$'
    ),
    -- boolean: a flag; limit: a count, NULL = unlimited.
    CONSTRAINT "plan_entitlements_value_check" CHECK (
        ("kind" = 'boolean' AND "bool_value" IS NOT NULL AND "limit_value" IS NULL)
        OR ("kind" = 'limit' AND "bool_value" IS NULL AND ("limit_value" IS NULL OR "limit_value" >= 0))
    )
);

CREATE UNIQUE INDEX "plan_entitlements_plan_version_id_key_key" ON "plan_entitlements"("plan_version_id", "key");

ALTER TABLE "plan_entitlements" ADD CONSTRAINT "plan_entitlements_plan_version_id_fkey"
    FOREIGN KEY ("plan_version_id") REFERENCES "plan_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "plan_prices" (
    "id" UUID NOT NULL,
    "plan_version_id" UUID NOT NULL,
    "currency" TEXT NOT NULL,
    "amount_minor" BIGINT NOT NULL,
    "interval" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT false,
    "placeholder" BOOLEAN NOT NULL DEFAULT true,
    "external_ref" TEXT,

    CONSTRAINT "plan_prices_pkey" PRIMARY KEY ("id"),
    -- IRR in rials (no minor unit), USD in cents. Never converted, never mixed.
    CONSTRAINT "plan_prices_currency_check" CHECK ("currency" IN ('IRR', 'USD')),
    CONSTRAINT "plan_prices_amount_minor_check" CHECK ("amount_minor" >= 0),
    CONSTRAINT "plan_prices_interval_check" CHECK ("interval" IN ('month', 'year', 'lifetime')),
    -- Reserved for a future payment provider's opaque id (none is chosen, decision #64).
    CONSTRAINT "plan_prices_external_ref_check" CHECK (
        "external_ref" IS NULL OR char_length("external_ref") BETWEEN 1 AND 200
    ),
    -- A placeholder price is never offered.
    CONSTRAINT "plan_prices_placeholder_check" CHECK (NOT ("placeholder" AND "active"))
);

CREATE UNIQUE INDEX "plan_prices_plan_version_id_currency_interval_key" ON "plan_prices"("plan_version_id", "currency", "interval");

ALTER TABLE "plan_prices" ADD CONSTRAINT "plan_prices_plan_version_id_fkey"
    FOREIGN KEY ("plan_version_id") REFERENCES "plan_versions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "user_plan_assignments" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "plan_version_id" UUID NOT NULL,
    "status" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "starts_at" TIMESTAMPTZ(3) NOT NULL,
    "ends_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "user_plan_assignments_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "user_plan_assignments_status_check" CHECK (
        "status" IN ('active', 'trial', 'canceled', 'expired')
    ),
    CONSTRAINT "user_plan_assignments_source_check" CHECK (
        "source" IN ('default', 'admin', 'future_provider')
    ),
    CONSTRAINT "user_plan_assignments_period_check" CHECK ("ends_at" IS NULL OR "ends_at" > "starts_at"),
    -- A trial always ends.
    CONSTRAINT "user_plan_assignments_trial_check" CHECK ("status" <> 'trial' OR "ends_at" IS NOT NULL)
);

CREATE INDEX "user_plan_assignments_user_id_starts_at_idx" ON "user_plan_assignments"("user_id", "starts_at");

CREATE INDEX "user_plan_assignments_plan_version_id_idx" ON "user_plan_assignments"("plan_version_id");

-- At most one active or trial assignment per user.
CREATE UNIQUE INDEX "user_plan_assignments_one_current_per_user" ON "user_plan_assignments"("user_id")
    WHERE "status" IN ('active', 'trial');

ALTER TABLE "user_plan_assignments" ADD CONSTRAINT "user_plan_assignments_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "user_plan_assignments" ADD CONSTRAINT "user_plan_assignments_plan_version_id_fkey"
    FOREIGN KEY ("plan_version_id") REFERENCES "plan_versions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A version moves draft → published → retired only; a published or retired version never
-- changes otherwise and is never deleted.
CREATE FUNCTION "plan_versions_guard"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" <> 'draft' THEN
      RAISE EXCEPTION 'plan_versions: a published version is never deleted'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."plan_id" IS DISTINCT FROM OLD."plan_id"
     OR NEW."version" IS DISTINCT FROM OLD."version"
     OR NEW."created_at" IS DISTINCT FROM OLD."created_at" THEN
    RAISE EXCEPTION 'plan_versions: identity columns are immutable'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" <> 'draft' AND (
       NEW."notes" IS DISTINCT FROM OLD."notes"
       OR NEW."published_at" IS DISTINCT FROM OLD."published_at"
       OR NOT (NEW."status" = OLD."status" OR (OLD."status" = 'published' AND NEW."status" = 'retired'))
       OR (OLD."status" = 'retired' AND NEW."retired_at" IS DISTINCT FROM OLD."retired_at")) THEN
    RAISE EXCEPTION 'plan_versions: a published version is immutable; create a new version instead'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "plan_versions_immutable"
  BEFORE UPDATE OR DELETE ON "plan_versions"
  FOR EACH ROW EXECUTE FUNCTION "plan_versions_guard"();

-- Entitlements and prices change only while their version is a draft. The one exception: a
-- price's `active`, `placeholder` and `external_ref` (offering or withdrawing it; the amount
-- itself never changes after publishing).
CREATE FUNCTION "plan_version_children_guard"() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  parent_status TEXT;
BEGIN
  SELECT "status" INTO parent_status FROM "plan_versions"
    WHERE "id" = (CASE WHEN TG_OP = 'DELETE' THEN OLD."plan_version_id" ELSE NEW."plan_version_id" END);
  IF TG_OP = 'UPDATE' AND NEW."plan_version_id" IS DISTINCT FROM OLD."plan_version_id" THEN
    RAISE EXCEPTION '%: plan_version_id is immutable', TG_TABLE_NAME USING ERRCODE = 'check_violation';
  END IF;
  -- parent_status IS NULL: the parent draft is being deleted (cascade).
  IF parent_status IS NULL OR parent_status = 'draft' THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'plan_prices' THEN
    IF NEW."id" = OLD."id"
       AND NEW."currency" = OLD."currency"
       AND NEW."amount_minor" = OLD."amount_minor"
       AND NEW."interval" = OLD."interval" THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION '%: the plan version is published; create a new version instead', TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER "plan_entitlements_immutable"
  BEFORE INSERT OR UPDATE OR DELETE ON "plan_entitlements"
  FOR EACH ROW EXECUTE FUNCTION "plan_version_children_guard"();

CREATE TRIGGER "plan_prices_immutable"
  BEFORE INSERT OR UPDATE OR DELETE ON "plan_prices"
  FOR EACH ROW EXECUTE FUNCTION "plan_version_children_guard"();

-- Users are never assigned a draft.
CREATE FUNCTION "user_plan_assignments_guard"() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT "status" FROM "plan_versions" WHERE "id" = NEW."plan_version_id") = 'draft' THEN
    RAISE EXCEPTION 'user_plan_assignments: a draft plan version cannot be assigned'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "user_plan_assignments_no_draft"
  BEFORE INSERT OR UPDATE OF "plan_version_id" ON "user_plan_assignments"
  FOR EACH ROW EXECUTE FUNCTION "user_plan_assignments_guard"();

-- seed:begin — interim catalog (ADR-0074; values are placeholders, decision #64). Idempotent:
-- upserts by key, children only while version 1 is still a draft, then version 1 is published.
-- Mirrored by PLAN_CATALOG_SEED in apps/api/src/modules/billing/plan-catalog.seed.ts (a test
-- keeps them equal).
INSERT INTO "plans" ("id", "key", "names", "sort_order", "active", "updated_at") VALUES
    (gen_random_uuid(), 'free', '{"en": "Free", "fa": "رایگان"}', 0, true, CURRENT_TIMESTAMP),
    (gen_random_uuid(), 'pro', '{"en": "Pro", "fa": "حرفه‌ای"}', 1, true, CURRENT_TIMESTAMP)
ON CONFLICT ("key") DO NOTHING;

INSERT INTO "plan_versions" ("id", "plan_id", "version", "status", "notes")
SELECT gen_random_uuid(), p."id", 1, 'draft', 'Interim placeholder limits (ADR-0074, decision #64).'
FROM "plans" p WHERE p."key" IN ('free', 'pro')
ON CONFLICT ("plan_id", "version") DO NOTHING;

INSERT INTO "plan_entitlements" ("id", "plan_version_id", "key", "kind", "bool_value", "limit_value")
SELECT gen_random_uuid(), v."id", e."key", e."kind", e."bool_value", e."limit_value"
FROM "plan_versions" v
JOIN "plans" p ON p."id" = v."plan_id"
JOIN (VALUES
    ('free', 'habits.active.max', 'limit', NULL::boolean, 10::bigint),
    ('free', 'goals.active.max', 'limit', NULL, 3),
    ('free', 'ai.coach', 'boolean', true, NULL),
    ('free', 'ai.monthly_requests', 'limit', NULL, 1000),
    ('free', 'ai.monthly_tokens', 'limit', NULL, 1000000),
    ('free', 'analytics.advanced', 'boolean', false, NULL),
    ('free', 'journal.advanced', 'boolean', false, NULL),
    ('free', 'planning.advanced', 'boolean', false, NULL),
    ('free', 'integrations', 'boolean', false, NULL),
    ('free', 'export.advanced', 'boolean', false, NULL),
    ('free', 'accountability', 'boolean', false, NULL),
    ('pro', 'habits.active.max', 'limit', NULL, NULL),
    ('pro', 'goals.active.max', 'limit', NULL, NULL),
    ('pro', 'ai.coach', 'boolean', true, NULL),
    ('pro', 'ai.monthly_requests', 'limit', NULL, 5000),
    ('pro', 'ai.monthly_tokens', 'limit', NULL, 5000000),
    ('pro', 'analytics.advanced', 'boolean', true, NULL),
    ('pro', 'journal.advanced', 'boolean', true, NULL),
    ('pro', 'planning.advanced', 'boolean', true, NULL),
    ('pro', 'integrations', 'boolean', true, NULL),
    ('pro', 'export.advanced', 'boolean', true, NULL),
    ('pro', 'accountability', 'boolean', true, NULL)
) AS e ("plan_key", "key", "kind", "bool_value", "limit_value") ON e."plan_key" = p."key"
WHERE v."version" = 1 AND v."status" = 'draft'
ON CONFLICT ("plan_version_id", "key") DO NOTHING;

INSERT INTO "plan_prices" ("id", "plan_version_id", "currency", "amount_minor", "interval", "active", "placeholder")
SELECT gen_random_uuid(), v."id", x."currency", x."amount_minor", x."interval", false, true
FROM "plan_versions" v
JOIN "plans" p ON p."id" = v."plan_id"
JOIN (VALUES
    ('pro', 'USD', 499::bigint, 'month'),
    ('pro', 'USD', 3999, 'year'),
    ('pro', 'IRR', 3000000, 'month'),
    ('pro', 'IRR', 30000000, 'year')
) AS x ("plan_key", "currency", "amount_minor", "interval") ON x."plan_key" = p."key"
WHERE v."version" = 1 AND v."status" = 'draft'
ON CONFLICT ("plan_version_id", "currency", "interval") DO NOTHING;

UPDATE "plan_versions" v SET "status" = 'published', "published_at" = CURRENT_TIMESTAMP
FROM "plans" p
WHERE p."id" = v."plan_id" AND p."key" IN ('free', 'pro') AND v."version" = 1 AND v."status" = 'draft';
-- seed:end
