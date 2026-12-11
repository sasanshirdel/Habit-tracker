# ADR-0088: Admin passkeys (WebAuthn) with `@simplewebauthn/server` 14.1.0

- **Status:** Accepted (completes P10-03; every choice is interim and reversible — decision #78)
- **Date:** 2026-12-12
- **Backlog:** P10-03 (#89), the follow-up recorded by ADR-0084. Builds on ADR-0083 (admin
  sessions, origins), ADR-0084 (MFA service, lockout, recovery codes, session rotation),
  ADR-0086 (step-up), ADR-0087 (audit log), ADR-0001 (dependency policy).
- **Owner questions:** ROADMAP decision #78.

## Context

PRD §4.1 and SECURITY.md §1 ask for MFA for every admin and a **phishing-resistant** factor
(passkey) for the Owner. ADR-0084 shipped TOTP and recovery codes and deferred WebAuthn because a
correct verifier needs CBOR/COSE parsing, signature formats and attestation handling — too risky
to hand-write — and a library needs its own ADR and pin. This ADR is that decision plus the design
of passkeys as an admin factor (API only; the admin UI is P10-06).

## Decision

### 1. Dependency: `@simplewebauthn/server` pinned to exactly `14.1.0`

- **Why a library:** WebAuthn verification (CBOR attestation objects, COSE keys for ES256 /
  EdDSA / RS256, DER/raw ECDSA signatures, flag and RP-id-hash checks) is security-critical
  parsing; a widely used, audited implementation is safer than our own.
- **Why this one:** the de-facto Node WebAuthn server library (FIDO-conformance-tested, used by
  many auth products), **MIT** licence, actively maintained (14.x line; releases monthly),
  **ships ESM** (`exports.import` → `esm/index.js`, plus CJS) and TypeScript types, Node ≥ 22
  (repo: Node 24). Dependencies (all MIT/Apache-2.0, pure JS, **no install scripts**, so
  `allowBuilds` is unchanged): `@levischuck/tiny-cbor`, `@hexagon/base64`, `@peculiar/asn1-*`,
  `@peculiar/x509` (attestation certificates, unused with `none` but imported), and
  `reflect-metadata` (already ours at 0.2.2). 23 packages added to the lockfile.
- **Why 14.1.0, not 14.2.0:** 14.2.0 was published three days before this change; 14.1.0 has been
  public for over a month with no advisory. Upgrades go through a normal reviewed PR.
- **Use is narrow:** `generateRegistrationOptions`, `verifyRegistrationResponse`,
  `generateAuthenticationOptions`, `verifyAuthenticationResponse` — imported only by
  `apps/api/src/modules/admin/admin-passkey.service.ts` (+ its unit test). No metadata service
  (MDS) and no attestation trust roots.
- Note: on import the library probes WebCrypto (post-quantum algorithms), which makes Node 24
  print `ExperimentalWarning` lines in test output; harmless.

### 2. Data (migration `20270112090000_admin_passkeys`, additive, forward-only)

- **`admin_passkeys`** — a separate table, not a new `admin_mfa_factor_kind` value as ADR-0084
  sketched, because an admin may hold **several** passkeys while `admin_mfa_factors` is unique per
  admin and kind. Columns: `credential_id` (raw bytes, **unique across all admins**, CHECK 16–1023),
  `public_key` (COSE_Key, CHECK 32–2048 bytes), `sign_count` (CHECK 0 … 2³²−1), `transports`,
  `backup_eligible`, `backed_up`, `name` (admin's label, 1–64), `created_at`, `last_used_at`.
  Public data only — nothing here is a secret — but still system data: not exported, no link to
  `users`, cascade with the identity.
- **`admin_webauthn_challenges`** — server-side challenges: 32 random bytes (CHECK), bound to one
  **admin session** (FK, cascade) and one **purpose** (`registration` | `sign_in` | `step_up`),
  unique per (session, purpose) so a new options request replaces the open one, `expires_at`
  CHECK ≤ 10 min after `created_at` (the app uses **2 minutes**). Expired rows of the admin are
  swept when a new challenge is created; all rows cascade with their session.
- **Why the database, not Redis:** the challenge must survive across two requests and be
  consumed exactly once together with checks against other tables; a row deleted with a
  conditional `DELETE` gives single use without another moving part, and rows die with sessions.

### 3. Relying party and origins (env, fail closed)

- `ADMIN_WEBAUTHN_RP_ID` — the RP id (lowercase host). **The accepted WebAuthn origins are exactly
  `ADMIN_CORS_ORIGINS`** (the admin app's origins, ADR-0083); start-up refuses an admin origin
  that is not on the RP id or below it, a non-https origin other than `localhost`, or an RP id
  with no admin origins. The customer origins can never be accepted (they are refused in
  `ADMIN_CORS_ORIGINS` already).
- `ADMIN_WEBAUTHN_RP_NAME` — label shown by authenticators (default `Habit Tracker Admin`).
- **Unset RP id:** every passkey route answers **503 `SERVICE_UNAVAILABLE`** (like an unset
  `ADMIN_MFA_ENCRYPTION_KEY` for TOTP); TOTP and recovery codes keep working; `GET /admin/mfa`
  reports `passkeys.available: false`.
- Changing the RP id voids every registered passkey (credentials are scoped to it).

### 4. Ceremonies

- **Registration** — `POST /admin/mfa/passkeys/registration/options` then
  `POST …/registration/verify { response, name? }`. Options: attestation **`none`**,
  `userVerification: "required"`, `residentKey: "preferred"`, algorithms ES256 / EdDSA / RS256,
  `excludeCredentials` = the admin's passkeys, user handle = the admin id's 16 bytes (opaque),
  user name/display name the fixed string `admin` (never the address — shown before MFA, as in
  ADR-0084). Verification: challenge consumed, origin ∈ admin origins, RP id hash, user presence
  **and user verification required**, format must be `none`. Failure: 400
  `ADMIN_PASSKEY_REGISTRATION_FAILED` (audited). A credential id already registered is refused.
- **Who may register:** the **same first-enrolment rule as TOTP** — a password-only session only
  while the identity has no confirmed factor (re-checked inside the storing transaction); that
  registration completes MFA (session rotated, ADR-0084 §8) and issues recovery codes when none
  are unused. Once a factor exists, adding a passkey needs an MFA-complete session **with a fresh
  step-up** (403 `ADMIN_MFA_REQUIRED` / `ADMIN_STEP_UP_REQUIRED`), so a stolen session cannot
  quietly plant its own passkey for persistence. The routes are `@AdminBeforeMfa()` (the service
  enforces the rule), pinned in the route-guards inventory.
- **Sign-in MFA** — `POST /admin/mfa/passkeys/authentication/options { purpose: "sign_in" }`
  (409 `ADMIN_PASSKEY_NOT_ENROLLED` when the identity has none; `allowCredentials` = its
  passkeys, `userVerification: "required"`), then `POST /admin/mfa/verify { method: "passkey",
response }` → same completion as TOTP (session rotation, new CSRF token).
- **Step-up** — options with `purpose: "step_up"` (MFA-complete session only), then
  `POST /admin/auth/step-up { method: "passkey", response }`; `{ code }` (TOTP) still works.
  This answers decision #76 (3)'s "passkeys later".
- **Single use, purpose and session binding:** the open challenge of (session, purpose) is
  **deleted by the first verification attempt, whatever its outcome**; it verifies only if it is
  unexpired and equals the challenge in `clientDataJSON`. A replayed response, a response for
  another session, or a sign-in challenge used for step-up (and vice versa) fails.
- **Failures** are the same 401 `ADMIN_MFA_INVALID_CODE` as wrong codes and count towards the
  same per-admin lockout (`admin-mfa`, ADR-0084 §9); the routes use the `admin-mfa` rate class.
- **Counter / clone detection:** the library's counter check is bypassed (counter 0 passed) so
  that only a **correctly signed** response can report a clone; then a counter that does not grow
  (when either side is non-zero) is refused (401), audited as `admin.mfa.passkey_clone_suspected`
  (system actor) and `admin.mfa.verify` refused `counter_regression`. The stored counter moves
  only forward via compare-and-set. Authenticators that always report 0 (synced passkeys) keep
  working. The passkey is not auto-disabled (owner question).
- **List / remove:** `GET /admin/mfa/passkeys` (self, no key material) and
  `DELETE /admin/mfa/passkeys/:id` (self + fresh step-up; another admin's or unknown id → 404).
  **Last-factor rule** across kinds: a passkey or the TOTP factor is removable only while another
  confirmed factor (TOTP or passkey) remains (409 `ADMIN_MFA_LAST_FACTOR`); recovery codes do not
  count. Passkeys therefore make a confirmed TOTP factor removable for the first time.

### 5. Owner policy flag (off)

`ADMIN_OWNER_PASSKEY_REQUIRED` (default **false**). When true: an Owner **who has a passkey** must
use it for sign-in MFA and step-up (TOTP refused with 403 `ADMIN_PASSKEY_REQUIRED`, audited
`passkey_required`), recovery codes remain the break-glass path, and the Owner's last passkey
cannot be removed. An Owner with no passkey is not locked out by turning it on. Whether to turn it
on, and whether to force Owners to register one, is decision #78 (decision #74 (1) accepted TOTP
for the Owner until passkeys existed).

### 6. Audit (ADR-0087)

New actions: `admin.mfa.passkey_registration_started`, `admin.mfa.passkey_registered` (success /
refused `invalid_response`), `admin.mfa.passkey_clone_suspected`, `admin.mfa.passkey_removed`
(success / refused `last_factor` | `owner_passkey_required`); passkey verification reuses
`admin.mfa.verify` with `method: "passkey"` and the purpose, step-up reuses `admin.auth.step_up`
with `method: "passkey"`. Details carry the passkey's row id, never credential ids, keys,
challenges or responses.

### 7. Tests without a browser

`apps/api/test/support/soft-authenticator.ts` is a software authenticator on `node:crypto`
(P-256 ES256 key, a ~30-line CBOR encoder) producing real `none` attestations and signed
assertions, with knobs for origin, RP id, user verification, challenge and counter — no extra
dependency. Unit tests verify it against the pinned library; integration tests drive the API.

## Alternatives considered

- **Hand-written verifier on `node:crypto`** — no dependency, but CBOR/COSE/attestation parsing is
  exactly where subtle bugs become authentication bypasses; rejected (ADR-0084 reasoning).
- **`@passwordless-id/webauthn`, `fido2-lib`** — smaller user base / slower maintenance, and
  `fido2-lib` is CJS-first; rejected.
- **Attestation `direct` + MDS trust** — lets us restrict authenticator models, but needs the FIDO
  metadata service, certificate roots and privacy prompts; not asked for by the issue. Deferred
  (owner question).
- **Challenges in Redis** (TTL native) — viable; the database was chosen for transactional single
  use and session cascade (see §2).
- **Passkeys as a value of `admin_mfa_factor_kind`** — would need dropping the per-kind unique
  index (one passkey per admin) or a partial index; a separate table is cleaner and additive.
- **Passkey-only (passwordless) admin sign-in** — out of scope; the password stays the first
  factor and the passkey is the second.

## Consequences

- Admins can register passkeys, complete sign-in MFA and step-up with them, and recovery codes
  still work. A new optional env trio must be set per environment for passkeys to work.
- Follow-ups: admin UI for passkeys (P10-06); passkey registration inside the P10-02 enrolment
  token flow (today that flow enrols TOTP; a token-enrolled admin can add a passkey after MFA);
  turning the Owner policy on (decision #78); attestation/MDS if wanted; auto-disable on clone.
