# ADR-0087: Admin audit log — one writer, minimised request context, redaction guard, hash chain, viewer API

- **Status:** Accepted (P10-05; owner questions open, ROADMAP decision #77)
- **Date:** 2026-12-12
- **Backlog:** P10-05 (#91). Extends ADR-0085 (append-only `admin_audit_events`), uses ADR-0083
  (admin authenticator, request context), ADR-0084 (MFA, lockout) and ADR-0086 (`audit.read`,
  denials, admin management). Implements PRD §4.7 and SECURITY.md §6 for the admin API. The viewer
  UI is P10-06.

## Context

P10-02 created a minimal append-only `admin_audit_events` table (trigger refuses UPDATE / DELETE /
TRUNCATE) written by three call sites with `recordAdminAudit`. P10-04 added admin management and
step-up records. Still missing (PRD §4.7, SECURITY.md §6, issue #91): request context (IP, user
agent, request id), before/after metadata with secrets redacted, records for sign-in / sign-out /
MFA / lockout / permission denials, a viewer with filters, a retention policy and INSERT/SELECT-only
grants. The customer security events deliberately store no IP or raw user agent (ADR-0023); admin
records are staff forensics, so some context is warranted, but minimised.

## Decision

1. **One writer.** `AdminAuditService` (`modules/admin/admin-audit.service.ts`) is the only entry
   point for Nest code: `record(event, tx?)` (inside the caller's transaction when given, so the
   record commits or rolls back with the change), `recordBestEffort(event)` for refusals that are
   answered anyway (a failed write is logged, never turns a 403 into a 500 or an allowance),
   `list(query)` for the viewer and `chainBreak()`. It delegates to `recordAdminAudit` in
   `admin-audit.ts`, which the operator CLI (owner bootstrap, outside Nest) calls directly — the
   same function, so there is exactly one write path. Every previous writer (bootstrap, enrolment,
   management, step-up) moved onto it.
2. **What is recorded** (`ADMIN_AUDIT_ACTIONS`, 21 actions): owner bootstrap / re-issue (P10-02),
   enrolment started / completed (refused with `invalid_token` as an `anonymous` actor),
   `admin.auth.sign_in` (success; refused `invalid_credentials` — target set only when the address
   belongs to an admin, the address itself never stored — or `locked`), `admin.auth.lockout`,
   `admin.auth.sign_out`, `admin.auth.step_up`, `admin.mfa.totp_enrolment_started`,
   `admin.mfa.totp_enrolled`, `admin.mfa.verify` (TOTP) and `admin.mfa.recovery_code_used`
   (success with remaining count / refused `invalid_code` or `locked`, with the purpose `sign_in`,
   `step_up` or `enrolment`), `admin.mfa.lockout`, `admin.mfa.recovery_codes_regenerated`,
   `admin.mfa.totp_removed` (refused `last_factor`), every admin-management write and refusal, and
   `admin.access.denied` for every authorization refusal after MFA (missing permission, undeclared
   route, stale step-up — with permission, role, method and route pattern). Not recorded: a request
   stopped earlier by the rate limiter, the origin / CSRF check or the MFA gate (those are noise
   and are in the access log), and reads of the log itself (decision #77).
3. **Columns (additive migration `20270111090000_admin_audit_log`).** `seq` (BIGSERIAL, unique),
   `actor_session_id`, generic `target_type` / `target_id` (both or neither; admin targets also
   keep `target_admin_id`), `request_id`, `ip_prefix`, `user_agent`, `before` / `after` (JSON
   objects ≤ 4 KB), `prev_hash` / `hash`. Actor type `anonymous` added (CHECK widened). Rows
   written before the migration keep NULLs (they cannot be updated).
4. **Minimised request context.** The admin authenticator records the client (Express `req.ip`,
   honouring `TRUST_PROXY`, and the `User-Agent`) and the resolved admin session in the in-memory
   request context; the writer stores only the **network prefix** (IPv4 /24, IPv6 /48 —
   `203.0.113.0/24`, CHECK refuses anything else), the user agent **clipped to 256 characters**
   (control characters removed), and the request id. The actor's session id is taken from the
   context when the actor is the request's admin. Outside a request (CLI, worker) these are NULL.
5. **Redaction guard.** `details`, `before` and `after` pass through `redactAuditPayload`: flat
   scalars only (nested values → `null`), at most 32 keys, strings clipped to 200 characters, and
   `[REDACTED]` for any key whose words include password / secret / token / code / otp / totp /
   hash / key / cookie / csrf / authorization / credential / ciphertext / seed / pin, and for any
   value shaped like a credential (≥ 24-character opaque run, PHC hash, 6–8 digit code,
   recovery-code shape, `otpauth:` URI, `Bearer …`). Callers still pass no secrets; the guard is
   the second line and is unit- and integration-tested.
6. **Tamper evidence: hash chain in the database.** A BEFORE INSERT trigger takes a
   transaction-scoped advisory lock, reassigns `seq` under it, sets `prev_hash` to the newest
   chained row's `hash` and `hash = SHA-256(prev_hash ‖ canonical jsonb text of the row)` (instant
   as epoch milliseconds; jsonb orders keys deterministically). Writer-supplied `seq` / hashes are
   overwritten, so even a raw INSERT is chained. The lock is held to the end of the writer's
   transaction, so concurrent writers chain one after another and a rolled-back row is never a
   predecessor; the trigger refuses to run outside READ COMMITTED (a snapshot could hide the
   newest row). `admin_audit_events_chain_break()` returns the `seq` of the first row that does
   not verify. The chain is unkeyed: it detects a row edited or removed in the middle by someone
   who bypassed the append-only trigger, not a rewrite of the whole tail by a database owner —
   anchoring the head hash outside the database is an owner question (#77).
7. **Viewer API.** `GET /api/v1/admin/audit-events` — `@RequireAdminPermission('audit.read')`
   (Owner and Super Admin in the ADR-0086 matrix; no step-up, the catalogue marks it read-only),
   not in OpenAPI. Newest first by `seq`, keyset cursor (`{ data, page }`, the shared pagination
   helpers, 400 `INVALID_CURSOR`), `limit` 1–100 (default 50), filters `actorAdminId`, `action`,
   `outcome`, `targetType` (+ `targetId`), `from` / `to` (`[from, to)`, ISO 8601). It returns the
   stored, already-redacted record plus `chained`. Reads are not audited (decision #77).
8. **Append-only, grants, retention.** The P10-02 trigger still refuses UPDATE / DELETE /
   TRUNCATE (re-tested). Restricting the runtime role to INSERT / SELECT cannot be done in a
   migration while one role runs both (docker-compose / CI superuser); the statements are in
   `docs/runbooks/admin-audit-log.md` for the deployment roles (P12-06). Retention: **kept
   indefinitely** for now — no purge job (the issue does not require one, and deleting needs the
   trigger lifted by a reviewed migration); the period is an owner question (#77).
9. **No new dependency, env var or error code.** SHA-256 is PostgreSQL's built-in `sha256()`;
   validation uses the existing `VALIDATION_FAILED` / `INVALID_CURSOR`. `LoginThrottle.
recordFailure` now returns `{ lockSeconds }` (customer callers ignore it).

## Consequences

- Every admin mutation and security-relevant admin event writes one record, in the same
  transaction as the change where there is one; a failing audit write fails the change (fail
  closed), except for denials (best effort, refusal stands).
- All audit writes are serialised by one advisory lock. Admin traffic is small; if it ever
  matters, the lock can become per-partition chains.
- `seq` is a BigInt: code that JSON-serialises raw rows must convert it (tests use a replacer).
- Existing records stay unchained and have no request context; the viewer shows them with
  `chained: false`.
- P10-06 builds the viewer UI on this API; P10-07 … P10-12 record their actions with
  `AdminAuditService.record` (generic `target`), adding names to `ADMIN_AUDIT_ACTIONS`.

## Alternatives considered

- **Keyed HMAC of the full IP** (pseudonymous but linkable across records): needs a new secret
  and still allows brute force of IPv4 with the key; the /24 and /48 prefix is enough to spot a
  network and is not an address. Owner may choose otherwise (#77).
- **Hash chain computed in the application**: a raw INSERT (operator, break-glass) would break
  or bypass it; the trigger chains every row.
- **pgcrypto / an audit extension**: not needed (`sha256()` is built in since PostgreSQL 11).
- **Auditing every rejected admin request** (origin, CSRF, MFA gate, rate limit): too noisy and
  unauthenticated input; those stay in the access log.
