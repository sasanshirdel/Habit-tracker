# ADR-0084: Admin MFA — TOTP and single-use recovery codes, session rotation; WebAuthn deferred

- **Status:** Accepted (P10-03; WebAuthn/passkeys followed in ADR-0088 — a separate `admin_passkeys`
  table rather than a new factor kind)
- **Date:** 2026-12-11
- **Backlog:** P10-03 (#89). Builds on ADR-0083 (admin identity, the `mfa_verified_at` seam),
  ADR-0017/0018 (token hashing, lockout), ADR-0011 (rate limits), ADR-0005 (separate admin).
- **Owner questions:** ROADMAP decision #74 (every choice below is interim and reversible).

## Context

PRD §4.1 and SECURITY.md §1 make MFA mandatory for every admin and ask for a phishing-resistant
factor (passkey) for the Owner. ADR-0083 left a password-only admin session that can only read
itself and sign out (403 `ADMIN_MFA_REQUIRED` everywhere else, ending after 5 minutes). This item
adds the second factor. P10-02 (owner bootstrap) needs "forced MFA enrolment" from here, and P10-04
(step-up) will reuse verification. There was **no field-encryption mechanism** in the repository
(SECURITY.md §7 deferred KMS envelope encryption to Phase 9/10), yet a TOTP secret must be stored
in recoverable form.

## Decision

1. **Factors now: TOTP + recovery codes. WebAuthn deferred.** A correct WebAuthn verifier needs
   CBOR/COSE parsing and attestation handling; hand-writing it is a security risk, and adding
   `@simplewebauthn/server` (with its transitive CBOR/ASN.1 packages) needs its own ADR, version
   pin and review, and an admin UI to exercise it (P10-06). It would not fit this item safely, so
   it is a follow-up (ROADMAP P10-03 entry, decision #74). The seam: `admin_mfa_factor_kind` gets a
   `webauthn` value and columns (credential id, public key, sign counter) additively;
   `AdminMfaService.hasConfirmedFactor` / `verify` take another method; nothing else changes.
   **No new dependency** in this item — TOTP, AES-GCM and hashing are `node:crypto`.
2. **Data** (migration `20270108090000_admin_mfa`, additive): `admin_mfa_factors` (admin FK
   cascade; `kind`; `totp_secret_ciphertext` (CHECK: present for TOTP, 30–256 bytes);
   `totp_last_step` (CHECK ≥ 0); `confirmed_at`; `last_used_at`; unique per admin and kind) and
   `admin_recovery_codes` (admin FK cascade; `code_hash` 32 bytes by CHECK, unique; `used_at`).
   System data like the other admin tables: not exported, no link to `users` (tests pin both).
3. **TOTP** (RFC 6238): HMAC-SHA1, 30 s, 6 digits, 160-bit random secret, T0 = 0; accepts the
   current step ± 1; **each step at most once** — the accepted step is stored with a
   compare-and-set (`totp_last_step < step`), so the same code (or an older one) is refused even
   by two concurrent requests. Codes are exactly 6 ASCII digits. Unit-tested against the RFC 4226
   and RFC 6238 (SHA-1) vectors. The provisioning URI names the issuer and the fixed account
   `admin` — never the address (it is shown before MFA).
4. **Secret at rest:** AES-256-GCM with `ADMIN_MFA_ENCRYPTION_KEY` (base64 of exactly 32 bytes,
   server environment / secret store only, wrapped so it never prints or serialises, startup
   errors name the variable only), a fresh 96-bit IV per secret, the admin id as AAD (a ciphertext
   moved to another admin's row does not open); layout `0x01 ‖ IV ‖ ciphertext ‖ tag` so a later
   format (KMS envelope, key id for rotation) is a new version byte. **Unset key:** TOTP
   enrolment and TOTP verification answer 503 `SERVICE_UNAVAILABLE` (fail closed); recovery codes
   still work. Losing the key makes TOTP factors unusable (recovery code, then re-enrol after the
   factor is reset by an operator — break-glass procedure is P10-02's).
5. **Recovery codes:** 10 per set, 80 random bits each, shown once as `xxxx-xxxx-xxxx-xxxx`
   (base32); case, spaces and hyphens ignored on input. Stored as SHA-256 over a domain prefix and
   the normalised code (high-entropy secret → fast hash, like ADR-0017 tokens). **Single use**
   (`used_at` set by a conditional update). Issued with the first confirmed factor; `POST
recovery-codes` (MFA-complete) replaces the whole set, voiding every old code.
6. **Routes** (`@AdminController('mfa')`, not in OpenAPI): `GET /admin/mfa` (status),
   `POST totp/enrolment`, `POST totp/enrolment/confirm`, `POST verify` (`{ method: "totp" |
"recovery_code", code }`) — all `@AdminBeforeMfa()`; `POST recovery-codes` and `DELETE totp` at
   the default `mfa` level. All writes need the admin CSRF token (ADR-0083). The route-guards
   inventory pins each level.
7. **Enrolment rule (the P10-02 seam):** a password-only session may enrol **only while the
   identity has no confirmed factor** (forced first enrolment); once one exists, a password-only
   session gets 403 `ADMIN_MFA_REQUIRED` and only an MFA-complete session can change factors. A
   factor is usable only after a valid code confirms it. P10-02 calls `AdminMfaService`
   (`hasConfirmedFactor`, `beginTotpEnrolment`, `confirmTotpEnrolment`) from its single-use
   enrolment flow, and will keep a `pending` identity from finishing enrolment without a factor.
8. **Completing MFA rotates the session** (`AdminSessionService.upgradeToMfa`): in one
   transaction the old row is revoked as `rotated` and a new row with a new 256-bit token and
   `mfa_verified_at` is created, keeping `created_at` and `expires_at` (completing MFA never extends
   the absolute lifetime). The response sets the new cookie and returns the new admin CSRF token.
9. **Abuse limits and errors:** rate-limit class **`admin-mfa`** (10 per 15 min per client
   address, own budget, fails closed) on every code-checking or enrolment route, plus a progressive
   **per-admin lockout** in the sign-in lockout's store under namespace `admin-mfa` (5 failed codes
   → 1 min, doubling to 15 min; while locked even a valid code gets 429 `RATE_LIMITED`, policy
   `login-account`, with `Retry-After`). **One answer** — 401 `ADMIN_MFA_INVALID_CODE` — for a wrong,
   malformed, replayed or spent code and for an identity with nothing enrolled. New error codes
   (fa/en messages): `ADMIN_MFA_INVALID_CODE`, `ADMIN_MFA_ALREADY_ENROLLED` (409),
   `ADMIN_MFA_LAST_FACTOR` (409), `ADMIN_MFA_ENROLMENT_REQUIRED` (409).
10. **No bypass, no last-factor removal:** no route, flag or env var turns MFA off; `DELETE totp`
    cancels a pending enrolment, but a confirmed factor is removed only while another confirmed
    factor remains — today never (409 `ADMIN_MFA_LAST_FACTOR`). Recovery codes are not a factor
    and do not count.

## Alternatives considered

- **`otplib` / `speakeasy`** for TOTP — ~60 lines of `node:crypto` against the RFC vectors are
  smaller than a dependency and its review; rejected per AGENTS.md (prefer no new dependency).
- **Storing the TOTP secret hashed** — impossible (the server must compute codes). **Plaintext with
  DB-level encryption only** — a database dump or backup would yield every admin's second factor.
- **Argon2id for recovery codes** — needless cost (and a DoS lever) for 80-bit random codes.
- **Implementing WebAuthn now** (with `@simplewebauthn/server`) — see Decision 1; deferred, not
  rejected. Until it lands the Owner signs in with TOTP (decision #74 asks whether to accept that).
- **Allowing first enrolment only through P10-02's enrolment token** — the strictest option, but
  P10-02 does not exist yet and existing (test-created) admins would have no way in. The interim
  rule (password-only session, no factor yet, 5-minute window) is reversible and is P10-02's hook.

## Consequences

- Admins can now complete MFA and reach `mfa` routes; every admin endpoint other than sign-in,
  sign-out, the session read and the MFA steps stays behind MFA (integration-tested).
- A new secret (`ADMIN_MFA_ENCRYPTION_KEY`) must be provisioned per environment before any admin
  can enrol TOTP; key rotation (re-encrypt with a new version byte / key id) is a follow-up.
- Follow-ups: **WebAuthn/passkeys** (and "passkey required for Owner"), the admin MFA UI
  (P10-06), audit events for enrol / verify / lockout / regenerate (P10-05), step-up reuse
  (P10-04), break-glass reset of a lost factor (P10-02), KMS envelope encryption (Phase 12).
