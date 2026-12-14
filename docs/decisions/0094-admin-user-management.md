# ADR-0094: Admin user management part 1 — exact-match directory, masked e-mail, audited reads, suspend / restore / forced sign-out

- **Status:** Accepted
- **Date:** 2026-12-14

## Context

PRD §3.15 (User Management) asks the admin console to search and filter users, show account and
subscription status, suspend and restore accounts, and to use "purpose-based, audited access for
any exceptional support access"; "sensitive user content must not be casually exposed to
administrators". Backlog P10-07 (#93) adds support-access grants with expiry and audit, and the
acceptance criterion "sensitive content not visible without a grant". The permissions already
exist in the catalogue (ADR-0086): `users.read` (Owner, Super Admin, Billing, Support),
`users.suspend` and `users.support_access` (Owner, Super Admin, Support; both step-up).

Until now the only way an admin could find a customer was the billing lookup (ADR-0092: exact id
or e-mail, `subscriptions.read`, not audited — decision #82 (4) deferred auditing to P10-07). A
customer account has no state for "suspended": only soft deletion (ADR-0025).

The risks: a directory is an enumeration surface over personal data (e-mail addresses); a profile
view can grow into a content view; a suspend that leaves sessions alive is no suspend; and admin
writes must be authorised, re-authenticated, explained, audited and safe to repeat.

## Decision

1. **Scope of part 1.** Directory, profile metadata, suspend / restore, forced sign-out. **No user
   content is reachable from the admin API at all** — so "sensitive content not visible without a
   grant" holds trivially. Support-access grants (`users.support_access`) to read content are part
   2 and need a user-consent decision first (decision #84 (5)). Resending verification / reset
   e-mails, deletion and role changes are not built either.
2. **Directory (`users.read`)** — `GET /api/v1/admin/users?q=&status=&cursor=&limit=`: `q` is an
   **exact** account id or an **exact** e-mail address (citext: case-insensitive) — no prefix,
   substring or fuzzy search, because a prefix search with a minimum length still lets an admin
   enumerate addresses letter by letter; without `q`, the newest accounts (keyset on the UUIDv7 id,
   1–100 per page), optionally only `active` or `suspended`. Soft-deleted accounts (in their
   restore window) are treated as not existing, like everywhere else (ADR-0025). The billing lookup
   uses the same exact-match function (`exactUserQuery`).
3. **Account metadata only.** Each item: id, e-mail (masked), `emailMasked`, e-mail verified,
   status, created at, locale, the subscription in force (plan key + status, or null for free) and
   `lastActiveOn` — the UTC day of the latest session use still on record (ended sessions are
   purged after the retention window, ADR-0023, so "no date" means none recently). The detail adds
   `suspendedAt` and the number of open sessions. The selected columns are a fixed constant
   (`USER_SELECT`): no habit, check-in, goal, task, journal, mood, focus, capture, review or AI
   table, no password credential, no token, no session token is ever read. The integration test
   pins the exact set of keys.
4. **E-mail masking.** Addresses are masked as `s***@g***.com` (first character, first character
   of the domain name, top-level domain). The full address needs the new permission
   **`users.email.read`** (no step-up; Owner and Super Admin only, decision #84 (2)). Searching by
   exact address works for every role with `users.read` — the admin already knows it — but the
   answer is still masked.
5. **Reads are audited.** Unlike the audit viewer (decision #77 (6)), reading customer records is
   recorded: `admin.users.searched` (how — `id` / `email` / `list` —, the status filter, the result
   count, first / next page, the account when exactly one matched; **never the searched address**)
   and `admin.users.viewed` (target user, `via: directory`). The billing lookup now records
   `admin.users.viewed` with `via: billing` (resolves decision #82 (4)). Read audits are written
   before the answer leaves; a failed audit write fails the read (fail closed).
6. **Suspension.** Additive migration `20270117090000_admin_user_management`: `users.suspended_at`
   (nullable, indexed) and the session revocation reasons `admin_suspended` / `admin_signed_out`.
   `POST /admin/users/:id/suspend` and `/restore` (`users.suspend`, step-up) take `{ reason
(3–200, no control characters), requestKey (UUID) }`. In **one transaction** under a row lock:
   the account row changes, on suspend every open session is revoked (`admin_suspended`) through
   `SessionService.revokeAllForUserIn`, and the audit record is appended with before / after
   (`status`, `activeSessions`), the reason, the request key (`attemptId`), the revoked count and the
   actor's role. A suspended account: `SessionService.resolve` refuses its sessions (401 even in a
   race with the revocation), and sign-in answers **403 `ACCOUNT_SUSPENDED`** — only after the
   password verified, so a wrong password or an unknown address still gets the one 401
   `INVALID_CREDENTIALS` and suspension reveals nothing to someone without the password. Restore
   lets the user sign in again; revoked sessions stay revoked. Password reset and e-mail
   verification links still work (they never open a session).
7. **Forced sign-out.** `POST /admin/users/:id/sign-out` (`users.suspend`, step-up, same body)
   revokes every open session (`admin_signed_out`) and is audited with the count; the account stays
   active.
8. **Idempotency by state.** A suspend of a suspended account, a restore of an active one, or a
   sign-out with nothing open answers `200 { changed: false, user }` and writes nothing (no second
   audit record) — whether or not the request key repeats. Concurrent requests serialise on the
   row lock (test: five parallel suspends → one change, one record).
9. **No customer notification and no customer security event** for admin actions in part 1 (the
   admin audit log is the record); decision #84 (4).
10. **Console.** Users page `/users` (nav with `users.read`): exact search + status filter, newest
    accounts with "load more", detail panel with the metadata and — with `users.suspend` — Suspend
    / Restore / Sign out everywhere, each behind a confirmation dialog with a reason, a per-attempt
    request key and the step-up prompt. fa / en identical keys, logical CSS, a standing note that
    content is never shown.
11. Routes are admin-only, not in the OpenAPI document (ADR-0005); the customer login route's
    OpenAPI description mentions the new 403 (its 403 response entry stays the documented CSRF
    refusal). No new dependency.

## Alternatives considered

- **Prefix / substring e-mail search with a minimum length** — convenient for support, but it is
  an enumeration oracle (one character at a time) over every customer address, and partial matches
  would have to be shown masked anyway. Rejected for part 1; owner question #84 (1).
- **Suspension as a subscription state** — the billing lifecycle already has `suspended` for plans;
  reusing it would mix "no paid features" with "no access". Rejected: a separate account column.
- **Revoke sessions only, without the `resolve` check** — a session created between the read and
  the revoke (sign-in race) would survive. The check costs one column in a query that already
  joins the user.
- **Delete sessions instead of revoking** — loses the reason; the retention clean-up deletes them
  later anyway (ADR-0026).
- **Same 401 for suspended sign-in** — hides the state from the legitimate user, who then retries
  or resets the password in vain; after a verified password nothing is leaked. Rejected.
- **Audit reads best effort** — a broken audit would silently allow unrecorded reads of personal
  data. Rejected: fail closed.

## Consequences

- Support can find an account only when they already know its id or address, or by paging the
  newest accounts with masked addresses; every look is in the audit log.
- `users.email.read` is a new catalogue entry: the RBAC matrix unit test, the route-guards
  inventory and the RBAC integration matrix pin it and the five new routes.
- The audit log grows with every directory page and profile open (small rows; retention is still
  decision #77 (3)).
- A new customer-visible error code `ACCOUNT_SUSPENDED` (fa / en in the web app).
- Part 2: support-access grants (consent, purpose, ≤ 30 min, step-up, audited start / end / every
  read), resend verification / reset e-mail through the existing flows, account deletion trigger
  (Owner / Super Admin), customer notice on suspension.
- Owner questions: ROADMAP decision #84.
