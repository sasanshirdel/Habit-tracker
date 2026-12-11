-- P10-03 (ADR-0005, ADR-0084, ADR-0088): admin passkeys (WebAuthn) as a second factor next to TOTP.
--
-- `admin_passkeys` holds an admin's registered WebAuthn credentials — public data only: the raw
-- credential id (unique across admins), the COSE public key, the last signature counter (a counter
-- that does not grow is refused as a possible clone), transport hints, backup flags and the
-- admin's own label. An admin may register several; attestation is `none` (no attestation
-- statement or certificate is stored).
--
-- `admin_webauthn_challenges` holds server-side challenges: 32 random bytes bound to one admin
-- session and one purpose (registration, sign-in MFA, step-up), at most one open per session and
-- purpose, short-lived (CHECK ≤ 10 minutes) and deleted by the first verification attempt
-- (single use). Rows cascade with their session and identity.
--
-- Both tables are system data of the admin domain (no `user_id`, no link to `users`), cascade with
-- their admin identity and are not part of any data export.
--
-- Additive only: one new enum type and two new tables; nothing that existed is touched.
-- Rollback (forward-only in practice; before any passkey exists): DROP TABLE
-- "admin_webauthn_challenges", "admin_passkeys"; DROP TYPE "admin_webauthn_challenge_purpose".

-- CreateEnum
CREATE TYPE "admin_webauthn_challenge_purpose" AS ENUM ('registration', 'sign_in', 'step_up');

-- CreateTable
CREATE TABLE "admin_passkeys" (
    "id" UUID NOT NULL,
    "admin_identity_id" UUID NOT NULL,
    "credential_id" BYTEA NOT NULL,
    "public_key" BYTEA NOT NULL,
    "sign_count" BIGINT NOT NULL DEFAULT 0,
    "transports" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "backup_eligible" BOOLEAN NOT NULL DEFAULT false,
    "backed_up" BOOLEAN NOT NULL DEFAULT false,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMPTZ(3),

    CONSTRAINT "admin_passkeys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "admin_webauthn_challenges" (
    "id" UUID NOT NULL,
    "admin_identity_id" UUID NOT NULL,
    "admin_session_id" UUID NOT NULL,
    "purpose" "admin_webauthn_challenge_purpose" NOT NULL,
    "challenge" BYTEA NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "admin_webauthn_challenges_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "admin_passkeys_credential_id_key" ON "admin_passkeys"("credential_id");

-- CreateIndex
CREATE INDEX "admin_passkeys_admin_identity_id_idx" ON "admin_passkeys"("admin_identity_id");

-- CreateIndex
CREATE UNIQUE INDEX "admin_webauthn_challenges_challenge_key" ON "admin_webauthn_challenges"("challenge");

-- CreateIndex
CREATE INDEX "admin_webauthn_challenges_admin_identity_id_idx" ON "admin_webauthn_challenges"("admin_identity_id");

-- CreateIndex
CREATE INDEX "admin_webauthn_challenges_expires_at_idx" ON "admin_webauthn_challenges"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "admin_webauthn_challenges_admin_session_id_purpose_key" ON "admin_webauthn_challenges"("admin_session_id", "purpose");

-- AddForeignKey
ALTER TABLE "admin_passkeys" ADD CONSTRAINT "admin_passkeys_admin_identity_id_fkey" FOREIGN KEY ("admin_identity_id") REFERENCES "admin_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_webauthn_challenges" ADD CONSTRAINT "admin_webauthn_challenges_admin_identity_id_fkey" FOREIGN KEY ("admin_identity_id") REFERENCES "admin_identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "admin_webauthn_challenges" ADD CONSTRAINT "admin_webauthn_challenges_admin_session_id_fkey" FOREIGN KEY ("admin_session_id") REFERENCES "admin_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Constraints Prisma cannot express (names follow <table>_<column>_check).

-- WebAuthn credential ids are 16–1023 bytes (WebAuthn L3 §6.1 caps them at 1023).
ALTER TABLE "admin_passkeys" ADD CONSTRAINT "admin_passkeys_credential_id_check"
    CHECK (octet_length("credential_id") BETWEEN 16 AND 1023);

-- A COSE_Key public key (EC2 P-256 ≈ 77 bytes, RSA-2048 ≈ 272 bytes, Ed25519 ≈ 44 bytes).
ALTER TABLE "admin_passkeys" ADD CONSTRAINT "admin_passkeys_public_key_check"
    CHECK (octet_length("public_key") BETWEEN 32 AND 2048);

-- The signature counter is an unsigned 32-bit value.
ALTER TABLE "admin_passkeys" ADD CONSTRAINT "admin_passkeys_sign_count_check"
    CHECK ("sign_count" BETWEEN 0 AND 4294967295);

-- The admin's label for the passkey.
ALTER TABLE "admin_passkeys" ADD CONSTRAINT "admin_passkeys_name_check"
    CHECK (char_length("name") BETWEEN 1 AND 64);

-- A challenge is exactly 32 random bytes.
ALTER TABLE "admin_webauthn_challenges" ADD CONSTRAINT "admin_webauthn_challenges_challenge_check"
    CHECK (octet_length("challenge") = 32);

-- Short-lived: expires after it was created and at most 10 minutes later.
ALTER TABLE "admin_webauthn_challenges" ADD CONSTRAINT "admin_webauthn_challenges_expires_at_check"
    CHECK ("expires_at" > "created_at" AND "expires_at" <= "created_at" + INTERVAL '10 minutes');
