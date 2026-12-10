# ADR-0085: Owner bootstrap — operator CLI, single-use enrolment token, forced TOTP enrolment, append-only admin audit

- **Status:** Accepted (P10-02; owner questions open, ROADMAP decision #75)
- **Date:** 2026-12-11
- **Backlog:** P10-02 (#88). Builds on ADR-0083 (admin identity: `pending` status, no HTTP route
  creates an admin), ADR-0084 (`AdminMfaService`: TOTP + recovery codes), ADR-0017 (token hashing),
  ADR-0081 (operator CLI pattern of the coupons tool). Implements SECURITY.md §2.

## Context

There is no admin until someone creates one, and SECURITY.md §2 / AGENTS.md forbid every default,
seeded, hard-coded or environment-provided admin credential. PRD §4.1 asks for an Owner created by
a documented, single-use, audited bootstrap that forces MFA enrolment. P10-01 left `admin_identities`
with a `pending` status and a nullable password hash; P10-03 built TOTP and recovery codes but not
passkeys (decision #74), and left a password-only "first enrolment" path for identities with no
factor. No admin audit log exists yet (P10-05).

## Decision

1. **CLI, never HTTP.** `pnpm --filter @habit/api admin:bootstrap-owner --email <address>
[--ttl-minutes 5–30]` (`node dist/modules/admin/bootstrap-owner.cli.js`, after `build`) — an
   operator with shell access to the server and its `DATABASE_URL`. It **never accepts, generates
   or prints a password** (`--password`/`--pw`/`--token` in any form is refused as a usage error);
   no HTTP route, seed, migration or env var creates an admin. A unit test pins that
   `owner-bootstrap.ts` is the only code that creates an admin identity, always `pending` with
   `password_hash = NULL`.
2. **Refuses if any Owner exists** — `pending`, `active` or `disabled` — so it cannot be used to
   take over. **Concurrency:** the check and the insert run in one transaction holding a
   transaction-scoped PostgreSQL advisory lock (`pg_advisory_xact_lock(hashtextextended(
'habit/admin-owner-bootstrap', 0))`), so concurrent runs are serialised and at most one creates
   an Owner (integration test: 6 parallel runs → 1 created, 5 refused). A partial unique index
   on `role = 'owner'` was not added: it would forbid ever having two Owners (a product decision —
   decision #75) and existing tests create several. An address used by another admin is refused
   too (`email_in_use`).
3. **Single-use, expiring enrolment token.** 256 random bits (base64url), printed once to the
   operator's terminal (a warning on stderr when stdout is not a TTY); only
   `SHA-256("habit/admin-enrolment-token/v1:" ‖ token)` is stored in `admin_enrolment_tokens`
   (32 bytes by CHECK). Lifetime `--ttl-minutes` (default and maximum **30**, minimum 5); the
   database refuses any token living longer than 30 minutes (CHECK). Spent (`used_at`) when
   enrolment completes. No new env var.
4. **Forced enrolment, then activation** (`/api/v1/admin/enrolment`, `@AdminPublic()` — the token
   is the credential —, admin origins only, rate-limit class `admin-mfa`, not in OpenAPI):
   `POST start { token, password }` sets the password the enrolling person chose (shared
   `newPasswordSchema`, Argon2id) and starts TOTP enrolment (`AdminMfaService.beginTotpEnrolment`,
   secret returned once); repeatable with the same token until it expires. `POST complete
{ token, code }` confirms TOTP (`confirmTotpEnrolment`: per-admin lockout, replay guard), issues
   the 10 recovery codes (once), then in one transaction spends the token and sets `active` —
   only if the identity is `pending`, has a password and a confirmed factor. Until then the
   identity cannot sign in. No session is issued; the Owner then signs in normally. One answer —
   401 `ADMIN_ENROLMENT_INVALID_TOKEN` (new code, fa/en) — for a malformed, unknown, expired or
   spent token or an identity that is no longer pending. The flow is generic (any `pending`
   identity with a token), so P10-04's invitations can reuse it.
5. **P10-03's password-only first enrolment.** An identity created by the bootstrap becomes
   `active` only after a factor is confirmed, and a `pending` one cannot sign in, so it can
   **never** hold a password-only session without a factor: the P10-03 path does not apply to it
   by construction. The path itself stays for identities created outside the CLI (tests, the
   break-glass reset below re-routes through enrolment instead); removing it is decision #75 (2).
6. **Owner factor: TOTP until passkeys ship** (decision #74 (1), restated in #75). When WebAuthn
   lands, enrolment requires a passkey for the Owner (SECURITY.md §2 step 4).
7. **Audit: minimal append-only `admin_audit_events`** (P10-05 extends it): `action` (dotted,
   CHECK), `outcome` (`success` | `refused`), `actor_type` (`operator` + `actor_label` = OS user /
   `SUDO_USER`, `admin` + `actor_admin_id`, `system`), `target_admin_id`, `host`, `details` (JSON
   object ≤ 4 KB: reason codes, lifetime, pid), `occurred_at`. **No foreign keys** (records outlive
   identities), never a token, password, secret or code. A trigger refuses UPDATE, DELETE and
   TRUNCATE. Actions now: `admin.owner.bootstrap` (created and refused — every refusal is
   recorded), `admin.owner.enrolment_reissued`, `admin.enrolment.completed`. Usage errors that
   never reach the database are not recorded. System data, not exported.
8. **Re-issue.** `--reissue` gives the Owner a new token only while it is still `pending`, has no
   password, no confirmed factor, its address matches and no unexpired unused token exists; same
   lock and audit. It covers an expired token and is the last step of break-glass recovery.
9. **Break-glass recovery is documentation only** ([runbook](../runbooks/admin-break-glass.md)): recovery code first; failing that, an operator with
   database-level access resets the Owner to `pending` (no password, factors, recovery codes or
   sessions) in one audited SQL transaction, then runs `--reissue`. No new bypass code path; the
   `--recover` flag SECURITY.md §2 mentions is decision #75 (4).

## Alternatives considered

- **Printing a temporary password** — a known password is exactly what §2 forbids.
- **Email the enrolment link** — the address is not yet verified and mail is not a trusted
  channel for an Owner credential; printing to the operator's terminal keeps it out of logs.
- **Unique partial index on Owner** — see Decision 2; the advisory lock gives the CLI guarantee
  without fixing "one Owner forever" in the schema.
- **Issuing a session at the end of enrolment** — saves one sign-in but makes the enrolment
  endpoint a second sign-in path; signing in normally exercises the real flow.
- **Reusing `coupon_audit_events`** — coupon-specific (FK to coupons); a generic admin table is
  what P10-05 needs.

## Consequences

- An installation can get its first Owner without any default credential; a second attempt is
  refused and audited, and concurrent attempts cannot create two.
- No new dependency and no new env var. New tables `admin_enrolment_tokens`,
  `admin_audit_events` (migration `20270109090000_admin_owner_bootstrap`, additive).
- Follow-ups: passkeys required for the Owner (#89 follow-up), the admin UI for enrolment
  (P10-06), invitations of further admins through the same enrolment (P10-04), the full audit log
  with request context, viewer and retention plus INSERT/SELECT-only grants on audit tables
  (P10-05), possibly a gated `--recover` command (decision #75).
