# ADR-0099: Security monitoring part 1 — audit-log-backed admin events, aggregated customer signals, a read-only security view

- **Status:** Accepted (P10-13 part 1). Every policy choice below is interim (ROADMAP decision #89).
- **Date:** 2026-12-15

## Context

Backlog P10-13 (#99), PRD §11 Phase 10: alerting on auth anomalies, admin activity and payment
anomalies, and an explicit endpoint-by-endpoint authorization review before production. This part
covers **security monitoring**; the authorization review report (the issue's acceptance criterion)
and payment anomalies are part 2.

What already exists and emits security-relevant facts:

- the hash-chained, append-only **admin audit log** (ADR-0087) already records every admin sign-in
  failure (reason `invalid_credentials` / `locked`, no address), sign-in and MFA lockouts, refused
  TOTP / passkey / recovery-code checks, passkey clone suspicion (ADR-0088), role changes, disables,
  enables and refused admin-management writes, and every `admin.access.denied`;
- customer sign-in (P2-02, ADR-0018) counts failures and locks an address in Redis, and P10-07
  (ADR-0094) refuses a right password on a suspended account — none of this is stored;
- the rate limiter (ADR-0011) answers 429 and logs at debug level only;
- `system_error_events` (ADR-0093) showed the pattern for an identifiers-only, write-capped,
  retention-bounded store fed through a platform token.

Constraints: no secrets, tokens, full e-mail addresses, message text or full IP addresses stored;
customer tables never reference admin tables; additive migration only; no new dependency; no
production security setting changes; no alerting provider exists.

## Decision

### 1. Admin events are read from the audit log, not copied

The audit log is already the tamper-evident record of admin security events. The security view maps
audit records to event types (`admin-security.policy.ts`, unit-tested):

| Type                               | Audit records                                                                      |
| ---------------------------------- | ---------------------------------------------------------------------------------- |
| `admin_sign_in_failed`             | `admin.auth.sign_in` refused                                                       |
| `admin_lockout`                    | `admin.auth.lockout`, `admin.mfa.lockout`                                          |
| `admin_mfa_failed`                 | `admin.mfa.verify` / `admin.mfa.recovery_code_used` / `admin.auth.step_up` refused |
| `admin_passkey_clone_suspected`    | `admin.mfa.passkey_clone_suspected`                                                |
| `admin_access_denied`              | `admin.access.denied`                                                              |
| `admin_role_changed`               | `admin.admins.role_changed` success                                                |
| `admin_disabled` / `admin_enabled` | `admin.admins.disabled` / `admin.admins.enabled` success                           |
| `admin_management_refused`         | any refused `admin.admins.*` write (escalation, last owner, state conflict)        |

Each admin event in the view **is** its audit record (same id, plus its `seq`), so there is one
source of truth, no second write on the admin path and nothing that can drift from the chain. Only
identifier-like `reason` / `purpose` values are taken from the record's details.

### 2. Customer signals: aggregated, capped, identifiers only

A platform contract `SECURITY_SIGNAL_RECORDER` (`common/security/security-signal-recorder.ts`,
like `SERVER_ERROR_RECORDER`) takes `{ type, detail?, ip? }`. Types: `customer_sign_in_failed`,
`customer_sign_in_lockout` (the failure that locked), `customer_sign_in_locked` (an attempt refused
while locked, 429 `login-account`), `customer_suspended_sign_in`, `rate_limited` (any route; `detail`
= the exceeded policy class names). Callers: `AuthService.login` and `RateLimitGuard` (both inject
it `@Optional()` and never let it throw).

`SecuritySignalsService` (system module) counts signals **in memory** per (type, detail, client
network prefix); the full address is reduced at once with the audit log's minimisation (IPv4 /24,
IPv6 /48 — `ipNetworkPrefix` moved to `common/request/ip-prefix.ts`). At most once a minute per
process (timer, `unref`ed, plus on shutdown) the buckets are written with **one `createMany`**; at
most 200 distinct buckets per window and process — further prefixes are counted in their type's
bucket without a prefix, so counts stay right while writes stay bounded under an address-spraying
flood. A failed write drops that window and logs the number dropped (the database may be the
incident). Nothing touches the database on the request path.

Additive migration `20270121090000_security_monitoring`: `security_signal_events` (`first_seen_at`,
`last_seen_at`, `type`, `detail`, `ip_prefix`, `count`), CHECKs on the type list, an
identifier-only detail, a prefix-only address, `count ≥ 1` and `last_seen_at ≥ first_seen_at`.
**No user id** (a targeted-account view is decision #89 (1)), no foreign key; system data, not
exported (privacy allowlist updated).

### 3. Retention

90 days (interim, decision #89 (2)): the daily worker job `system.security-signals-purge` (23:50
UTC, schedule `system.security-signals-purge-daily`, batched like the identity clean-up,
idempotent) deletes older rows, and the view never queries further back. The admin audit log keeps
its own interim keep-indefinitely retention (decision #77).

### 4. Admin security view

New permission **`security.read`** (no step-up, not owner-only) — Owner (all) and Super Admin (all
but owner-only); no limited role holds it (decision #89 (6)). Admin API, not in OpenAPI:

- `GET /api/v1/admin/security/overview` — counts per type over 15 min, 24 h and 7 d, and the
  threshold flags of the 15-minute window;
- `GET /api/v1/admin/security/events?type=&source=admin|customer&hours=1|24|168|720|2160&limit=1–200`
  — admin events (audit id, `seq`, actor / target admin ids, network prefix, reason / purpose) and
  signal rows (count, first / last seen, prefix, policy), merged newest first;
- `GET /api/v1/admin/security/audit-chain` — runs `admin_audit_events_chain_break()` on demand
  (read-only) and returns `intact`, `firstBrokenSeq`, the record count and the head `seq` / hash so
  the Owner can note the head outside the database (anchoring, decision #89 (7)).

Every read is audited **`admin.security.viewed`** (details: view, filters, result count, actor role)
in the same transaction as the reads — if the audit write fails, nothing is returned. The
audit-chain check records itself first, so the verification covers its own record.

### 5. Threshold flags in the view only

`SECURITY_THRESHOLDS` (15-minute window): admin sign-in failures ≥ 10, admin MFA failures ≥ 5,
admin lockout ≥ 1, passkey clone suspicion ≥ 1, admin access denials ≥ 20, refused admin management
≥ 3, customer sign-in failures ≥ 100, customer lockouts ≥ 10, suspended-account sign-ins ≥ 10,
rate-limit refusals ≥ 300. Flags are computed on read and shown in the console only. **No external
alerting** — there is no provider (decision #89 (5)). Customer signals can be up to one minute late.

### 6. Admin console

Security monitoring page `/monitoring` (nav item with `security.read`, before "My security"):
flags, counts table (15 min / 24 h / 7 d), "Verify now" for the chain with the head seq / hash, and
the event list with source / type / period filters. fa / en with identical keys, logical CSS,
design tokens only.

## Consequences

- One source of truth for admin events; the view is only as complete as the audit log (anything an
  admin flow does not audit is not monitored — part 2's authorization review checks coverage).
- Customer brute force, lockouts, suspended-account probing and rate-limit floods become visible
  per network with bounded writes (≤ 1 INSERT per minute per process).
- Per-process aggregation means up to one minute of delay and, on a crash, loss of at most one
  minute of counts.
- Admin reads of the view add audit records; the audit log keeps growing (decision #77).

## Alternatives considered

- **A unified `security_events` table written from the audit writer** — duplicates the chain's
  content, adds a write inside every audited transaction, and can diverge from it. Rejected.
- **One row per customer signal (like `system_error_events`)** — a flood would hit the per-minute
  cap and lose counts; aggregation keeps exact counts with fewer rows.
- **Storing the customer user id / a hashed e-mail** — would allow a per-account view but makes the
  table user data (export, purge) and a pseudonymous e-mail hash is brute-forceable. Deferred to the
  owner (decision #89 (1)).
- **E-mail / chat alerts** — no provider; decided by the owner later (decision #89 (5)).

## Not built (part 2 / later)

The endpoint-by-endpoint authorization review report and an automated authz matrix over 100 % of
routes (the issue's acceptance criterion), payment anomaly monitoring, external alerting, automatic
passkey disable on clone suspicion (decision #78 (5)), chain-head anchoring outside the database,
per-account customer views, monitoring of customer MFA (none exists).
