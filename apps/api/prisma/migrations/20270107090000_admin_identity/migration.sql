-- P10-01 (#87, ADR-0005, ADR-0083): administrative identity foundation.
--
-- A separate identity domain for staff and the owner: `admin_identities` and `admin_sessions`
-- have no relation to `users` (no FK either way, no flag on `users`), so no customer account can
-- become an admin and an admin is never a customer. Both tables are system data: no `user_id`,
-- not in the data export, untouched by account deletion and the purge.
--
-- Nothing here creates an admin. There is no seed, no default identity and no password in this
-- migration (SECURITY.md §2); the first Owner is created by the operator CLI of P10-02. MFA
-- columns arrive with P10-03 (`mfa_verified_at` on the session is the seam).
--
-- Additive only: three new enum types and two new tables; nothing that existed is touched.
-- Rollback (before any admin exists): DROP TABLE "admin_sessions", "admin_identities"; DROP TYPE
-- "admin_session_revocation_reason", "admin_identity_status", "admin_role".
-- Generated with `prisma migrate diff`, then extended by hand with the CHECK constraints Prisma
-- cannot express.

-- CreateEnum
CREATE TYPE "admin_role" AS ENUM ('owner', 'super_admin', 'billing_admin', 'support_admin', 'content_admin', 'read_only_analyst');

-- CreateEnum
CREATE TYPE "admin_identity_status" AS ENUM ('pending', 'active', 'disabled');

-- CreateEnum
CREATE TYPE "admin_session_revocation_reason" AS ENUM ('sign_out', 'rotated');

-- CreateTable
CREATE TABLE "admin_identities" (
    "id" UUID NOT NULL,
    "email" CITEXT NOT NULL,
    "role" "admin_role" NOT NULL,
    "status" "admin_identity_status" NOT NULL DEFAULT 'pending',
    "password_hash" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "admin_identities_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_sessions" (
    "id" UUID NOT NULL,
    "admin_identity_id" UUID NOT NULL,
    "token_hash" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "mfa_verified_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "revoked_reason" "admin_session_revocation_reason",

    CONSTRAINT "admin_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_identities_email_key" ON "admin_identities"("email");

-- CreateIndex
CREATE UNIQUE INDEX "admin_sessions_token_hash_key" ON "admin_sessions"("token_hash");

-- CreateIndex
CREATE INDEX "admin_sessions_admin_identity_id_idx" ON "admin_sessions"("admin_identity_id");

-- CreateIndex
CREATE INDEX "admin_sessions_expires_at_idx" ON "admin_sessions"("expires_at");

-- AddForeignKey
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_admin_identity_id_fkey" FOREIGN KEY ("admin_identity_id") REFERENCES "admin_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Constraints Prisma cannot express (names follow <table>_<column>_check).

-- Same address rules as `users_email_check` (trimmed, 3–254 characters, an "@" after the first).
ALTER TABLE "admin_identities" ADD CONSTRAINT "admin_identities_email_check"
    CHECK (char_length("email") BETWEEN 3 AND 254 AND "email" = btrim("email") AND position('@' in "email") > 1);

-- Only Argon2id PHC strings, so a plaintext or legacy hash can never be stored.
ALTER TABLE "admin_identities" ADD CONSTRAINT "admin_identities_password_hash_check"
    CHECK ("password_hash" IS NULL OR ("password_hash" LIKE '$argon2id$v=19$%' AND char_length("password_hash") <= 512));

-- An identity that may sign in has a password; a pending one may not have finished enrolment yet.
ALTER TABLE "admin_identities" ADD CONSTRAINT "admin_identities_status_check"
    CHECK ("status" <> 'active' OR "password_hash" IS NOT NULL);

-- SHA-256 digest (32 bytes) of a 256-bit random token, never the token itself.
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_token_hash_check"
    CHECK (octet_length("token_hash") = 32);

-- Short sessions by construction: whatever the configuration says, no admin session can outlive
-- 12 hours (the largest ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES accepts).
ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_expires_at_check"
    CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + interval '12 hours');

ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_last_used_at_check"
    CHECK ("last_used_at" >= "created_at");

ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_mfa_verified_at_check"
    CHECK ("mfa_verified_at" IS NULL OR "mfa_verified_at" >= "created_at");

ALTER TABLE "admin_sessions" ADD CONSTRAINT "admin_sessions_revoked_check"
    CHECK (("revoked_at" IS NULL) = ("revoked_reason" IS NULL));
