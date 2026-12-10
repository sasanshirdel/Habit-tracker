-- P10-03 (ADR-0005, ADR-0084): admin multi-factor authentication — TOTP factors and recovery codes.
--
-- `admin_mfa_factors` holds an admin's second factors (TOTP now; WebAuthn/passkeys are a recorded
-- follow-up and arrive as a new enum value + columns). The TOTP shared secret is stored only as
-- AES-256-GCM ciphertext (key `ADMIN_MFA_ENCRYPTION_KEY`, server environment only, AAD bound to
-- the factor's admin), never in plaintext. `totp_last_step` is the last accepted RFC 6238 time step
-- (replay protection: a code is accepted only for a later step). A factor is usable only once
-- `confirmed_at` is set (enrolment proved by a valid code).
--
-- `admin_recovery_codes` holds single-use recovery codes as SHA-256 hashes (32 bytes, CHECK) of
-- 80-bit random codes; `used_at` marks a spent code. Regenerating deletes the old set.
--
-- Both tables are system data of the admin domain (no `user_id`, no link to `users`), cascade
-- with their admin identity and are not part of any data export.
--
-- Additive only: one new enum type and two new tables; nothing that existed is touched.
-- Rollback (before any factor exists): DROP TABLE "admin_recovery_codes", "admin_mfa_factors";
-- DROP TYPE "admin_mfa_factor_kind".

-- CreateEnum
CREATE TYPE "admin_mfa_factor_kind" AS ENUM ('totp');

-- CreateTable
CREATE TABLE "admin_mfa_factors" (
    "id" UUID NOT NULL,
    "admin_identity_id" UUID NOT NULL,
    "kind" "admin_mfa_factor_kind" NOT NULL,
    "totp_secret_ciphertext" BYTEA,
    "totp_last_step" BIGINT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "confirmed_at" TIMESTAMPTZ(3),
    "last_used_at" TIMESTAMPTZ(3),

    CONSTRAINT "admin_mfa_factors_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_recovery_codes" (
    "id" UUID NOT NULL,
    "admin_identity_id" UUID NOT NULL,
    "code_hash" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "used_at" TIMESTAMPTZ(3),

    CONSTRAINT "admin_recovery_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_mfa_factors_admin_identity_id_kind_key" ON "admin_mfa_factors"("admin_identity_id", "kind");

-- CreateIndex
CREATE UNIQUE INDEX "admin_recovery_codes_code_hash_key" ON "admin_recovery_codes"("code_hash");

-- CreateIndex
CREATE INDEX "admin_recovery_codes_admin_identity_id_idx" ON "admin_recovery_codes"("admin_identity_id");

-- AddForeignKey
ALTER TABLE "admin_mfa_factors" ADD CONSTRAINT "admin_mfa_factors_admin_identity_id_fkey" FOREIGN KEY ("admin_identity_id") REFERENCES "admin_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_recovery_codes" ADD CONSTRAINT "admin_recovery_codes_admin_identity_id_fkey" FOREIGN KEY ("admin_identity_id") REFERENCES "admin_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Constraints Prisma cannot express (names follow <table>_<column>_check).

-- A TOTP factor always has its encrypted secret (version byte + 12-byte IV + ≥ 1 byte + 16-byte tag).
ALTER TABLE "admin_mfa_factors" ADD CONSTRAINT "admin_mfa_factors_totp_secret_check"
    CHECK ("kind" <> 'totp' OR ("totp_secret_ciphertext" IS NOT NULL AND octet_length("totp_secret_ciphertext") BETWEEN 30 AND 256));

-- A time step is a non-negative counter.
ALTER TABLE "admin_mfa_factors" ADD CONSTRAINT "admin_mfa_factors_totp_last_step_check"
    CHECK ("totp_last_step" IS NULL OR "totp_last_step" >= 0);

-- Only the SHA-256 of a recovery code is stored.
ALTER TABLE "admin_recovery_codes" ADD CONSTRAINT "admin_recovery_codes_code_hash_check"
    CHECK (octet_length("code_hash") = 32);
