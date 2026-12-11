-- P10-04 (#90, ADR-0086): admin RBAC and step-up re-authentication.
--
-- Roles were stored since P10-01 (`admin_role`); permissions are code (the catalogue in
-- `common/auth/admin-permissions.ts` and the role matrix in `modules/admin/admin-rbac.ts`), so
-- the only schema change is when an admin session last re-verified a second factor (step-up,
-- `POST /api/v1/admin/auth/step-up`). Sensitive permissions require the later of
-- `mfa_verified_at` and `reauthenticated_at` within `ADMIN_STEP_UP_MAX_AGE_MINUTES` (default 5).
--
-- Disabling an admin (admin management, `POST /api/v1/admin/admins/:id/disable`) also revokes its
-- open sessions with the new reason `admin_disabled`, so re-enabling never revives them.
--
-- Additive only: one nullable column and its CHECK, one enum value; existing rows keep NULL (no
-- step-up yet). Nothing creates an admin, a role or a password. Rollback: ALTER TABLE
-- "admin_sessions" DROP COLUMN "reauthenticated_at" (the enum value can stay unused).

-- AlterEnum
ALTER TYPE "admin_session_revocation_reason" ADD VALUE 'admin_disabled';

-- AlterTable
ALTER TABLE "admin_sessions" ADD COLUMN "reauthenticated_at" TIMESTAMPTZ(3);

-- A step-up happens inside a session that already completed MFA, never before it.
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_reauthenticated_at_check"
    CHECK ("reauthenticated_at" IS NULL OR ("mfa_verified_at" IS NOT NULL AND "reauthenticated_at" >= "mfa_verified_at"));
