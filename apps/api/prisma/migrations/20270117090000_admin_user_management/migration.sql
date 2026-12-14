-- P10-07 part 1 (#93, ADR-0094): admin user management.
--
-- An administrator with `users.suspend` may suspend a customer account (`POST
-- /api/v1/admin/users/:id/suspend`) and restore it. A suspended account cannot sign in and every
-- open session is revoked in the same transaction with the new reason `admin_suspended`; a forced
-- sign-out (`POST /api/v1/admin/users/:id/sign-out`) revokes them with `admin_signed_out`. Who
-- suspended the account and why lives in the append-only admin audit log, not here.
--
-- Additive only: one nullable column, its index and two enum values; existing rows keep
-- NULL (not suspended). Rollback: DROP INDEX "users_suspended_at_idx"; ALTER TABLE "users" DROP
-- COLUMN "suspended_at" (the enum values can stay unused).

-- AlterEnum
ALTER TYPE "session_revocation_reason" ADD VALUE 'admin_suspended';
ALTER TYPE "session_revocation_reason" ADD VALUE 'admin_signed_out';

-- AlterTable
ALTER TABLE "users" ADD COLUMN "suspended_at" TIMESTAMPTZ(3);

-- CreateIndex: the admin user list filters on suspended accounts.
CREATE INDEX "users_suspended_at_idx" ON "users"("suspended_at");
