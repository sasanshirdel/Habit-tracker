# ADR-0083: Admin identity foundation — separate tables, cookie, sessions and API namespace

- **Status:** Accepted (P10-01; MFA, bootstrap, RBAC and audit follow in P10-02 … P10-05)
- **Date:** 2026-12-10
- **Backlog:** P10-01 (#87). Implements the identity part of ADR-0005 on the patterns of the
  customer identity (ADR-0017 data model, ADR-0018 sign-in, ADR-0019 CSRF and deny by default,
  ADR-0011 rate limits).
- **Owner questions:** ROADMAP decision #73 (every choice below is interim and reversible).

## Context

PRD §4.1 and ADR-0005 require a **separate administrative identity**: the owner uses a dedicated
admin identity, a customer account never becomes an admin through a flag, and customer and admin
sessions must not be able to reach each other's API. SECURITY.md §1 fixes the shape (separate
table, `/api/v1/admin/*` only, `__Host-admin_session` with `SameSite=Strict` and short idle +
absolute timeouts, mandatory MFA); §2 forbids any default, seeded, hard-coded or env-provided
admin credential. The rest of Phase 10 builds on this item: P10-02 (operator CLI bootstrap with
single-use enrolment), P10-03 (MFA: passkeys / TOTP / recovery codes), P10-04 (RBAC + step-up),
P10-05 (append-only audit log) and P10-06 (the `apps/admin` app on its own origin). This ADR
decides only what those items need to stand on, and leaves them clear seams.

## Decision

1. **Data model** (migration `20270107090000_admin_identity`, additive only):
   - `admin_identities` — `id` (UUIDv7), `email` (citext, unique among admins, same CHECK as
     `users.email`), `role` (`admin_role`: the six PRD §4.3 roles; stored now, **enforced by
     P10-04**), `status` (`pending` default / `active` / `disabled`), `password_hash` (nullable;
     Argon2id PHC only, CHECK; `active` requires one, CHECK). No relation to `users` in either
     direction and no admin column on `users` (integration-tested).
   - `admin_sessions` — `admin_identity_id` (FK cascade), `token_hash` (SHA-256 of a 256-bit
     token, unique, 32 bytes by CHECK), `created_at`, `last_used_at`, `expires_at` (CHECK:
     after `created_at` and **at most 12 hours after it**), `mfa_verified_at` (nullable — the P10-03
     seam), `revoked_at` / `revoked_reason` (`sign_out` / `rotated`).
   - Both are **system data**: no `user_id`, not in the data export, untouched by account
     deletion and the purge (listed in the privacy catalog test).
   - **No seed, default identity or password** anywhere. Tests insert admins directly.
2. **API namespace and guard.** Admin controllers use `@AdminController(path)` →
   `/api/v1/admin/<path>`, marked as admin and `@ApiExclude()`d (admin routes are never documented;
   the OpenAPI generator already refuses them — the published paths, schemas and tags are
   unchanged). The global customer `AuthGuard` checks first whether a route is an admin route
   (the marker **or** a controller path under `admin/`) and, if so, never applies the customer
   session, customer CSRF token or `@Public()`; it hands the request to the admin module's
   `ADMIN_AUTHENTICATOR` and answers 401 when none is registered (fail closed). One guard decides
   both domains, so the order of global guards cannot open a gap. Admin access levels:
   `mfa` (**default**), `session` (`@AdminBeforeMfa()`), `optional` and `public`
   (`@AdminPublic()`); the route-guards test pins every admin route and its level and checks that
   exactly the routes under `/admin` are admin routes.
3. **Admin authenticator**, per request: (1) origin on **every** method — `Origin` must be one of
   `ADMIN_CORS_ORIGINS` exactly (`null` and cross-site `Sec-Fetch-Site` refused; non-browser
   requests pass) → 403 `CSRF_FAILED`; (2) `public` stops; (3) `__Host-admin_session` must open an
   active admin session → 401 `UNAUTHENTICATED` (dead cookie cleared); (4) unsafe methods need
   `X-CSRF-Token` = `HMAC-SHA256(admin token, "habit/admin-csrf/v1")` — a customer token never
   matches → 403 `CSRF_FAILED`; (5) `mfa` routes need `mfa_verified_at` → 403 `ADMIN_MFA_REQUIRED`
   (new error code, fa/en messages); then `@CurrentAdmin()` gets the principal (a separate map from
   the customer principal).
4. **Cookie** `__Host-admin_session`: `HttpOnly; Secure; SameSite=Strict; Path=/`, no `Domain`
   (host-only by the prefix), `Max-Age` = the session's hard end. The name is the separation (the
   `__Host-` prefix requires `Path=/`, so a distinct path is impossible); each domain reads only
   its own cookie, and the tokens live in different tables, so swapping the names does not help.
5. **CORS / origins.** `ADMIN_CORS_ORIGINS` (default empty: no browser may call the admin API) is
   the CORS allow-list **and** CSRF trust list of `/api/v1/admin/*` only; every other path keeps
   `CORS_ORIGINS`. The two lists may not share an origin (refused at start-up). The admin path
   match is case-insensitive like Express routing.
6. **Timeouts** (config with safe defaults, checked on every request — no session cache):
   idle `ADMIN_SESSION_IDLE_TIMEOUT_MINUTES` (5–60, default **15**) from `last_used_at`
   (touched at most once a minute and at least four times per idle window); absolute
   `ADMIN_SESSION_ABSOLUTE_TIMEOUT_MINUTES` (30–720, default **8 h**, idle ≤ absolute) from
   `created_at`, also capped by the stored `expires_at` — lowering the setting shortens existing
   sessions, raising it never lengthens them; the database caps every session at 12 h.
   A session that has not completed MFA ends **5 minutes** after sign-in. Ended sessions are
   deleted 30 days after they ended, at the admin's next sign-in.
7. **Sign-in** `POST /admin/auth/login` (`@AdminPublic()`): strict body (email, password; customer
   field rules), rate-limit class **`admin-auth`** (new: 5 per 15 min per client address, own
   budget, fails closed) plus the progressive per-address lockout of ADR-0018 in its own key
   namespace `admin-email` (an admin lockout never locks the customer address and vice versa).
   **One Argon2id verification on every path** (shared `PasswordHasher` and its dummy hash) and
   **one answer** (401 `INVALID_CREDENTIALS`) for unknown, `pending`, `disabled`, password-less
   identities, wrong passwords — and a customer's own credentials. A presented admin cookie is
   revoked as `rotated` (fixation). The new session is **password-only**: `{ mfaRequired: true,
expiresAt, csrfToken }`.
   `GET /admin/auth/session` (`@AdminBeforeMfa()`): `mfaVerified`, `expiresAt`, `idleExpiresAt`,
   `csrfToken`, and `admin { id, email, role }` **only after MFA** (`null` before — a password alone
   discloses neither the role nor the address). `POST /admin/auth/logout`
   (`@AdminPublic({ session: 'optional' })`): revokes and clears; 204 also without a session; the
   admin CSRF token is required when a live session is presented.
8. **MFA seam (P10-03).** Mandatory MFA is not built yet, so an admin can sign in with a password
   but reach nothing except the session read and sign-out; every other admin route (default `mfa`)
   answers 403 `ADMIN_MFA_REQUIRED`. P10-03 adds its verification routes as `@AdminBeforeMfa()`,
   sets `mfa_verified_at` and **rotates the session token** (privilege change).
9. **No admin creation over HTTP**: no sign-up, invite, reset or promotion route exists; P10-02's
   operator CLI creates the first Owner (`pending` until enrolment sets password and MFA).
10. **No new dependency.** Argon2id (`node:crypto`), cookies and HMAC are the customer code paths.

## Alternatives considered

- **A role/flag on `users`** — rejected by PRD §4.1 and ADR-0005.
- **A second global `AdminAuthGuard` after the customer guard** — rejected: the customer guard
  would have to "pass" admin routes, and forgetting to register the second guard (or reordering
  modules) would make every admin route public. Delegating from the one global guard fails closed.
- **Refuse admin sign-in entirely until MFA exists** — would leave the cookie, session, timeout,
  CSRF and cross-domain rules untested over HTTP until P10-03. A password-only session that can
  do nothing but read itself and sign out, and dies after 5 minutes, gives the same safety with a
  testable foundation.
- **A distinct cookie path (`/api/v1/admin`)** — not allowed with the `__Host-` prefix, which is
  worth more (no `Domain`, cannot be set by a sibling subdomain).
- **Reusing the `auth` rate-limit class** — would let customer sign-in traffic from an address
  spend the admin budget and allow 10 attempts per 5 minutes instead of 5 per 15.

## Consequences

- A separate admin origin and API namespace exist before any admin feature; P10-02 … P10-06 add
  enrolment, MFA, permissions, audit and the app without changing the session model.
- No admin can do anything useful until P10-03 lands — intentional.
- Admin sign-in, sign-out and session events are **not audited yet**: the append-only admin audit
  log is P10-05, which must cover `admin.login.succeeded` / `failed` / `logout` from this flow.
- No "sign out everywhere", session list or admin-session retention job yet (sessions are short
  and purged per admin at sign-in); revisit with P10-04/P10-05.
- Open for the owner (decision #73): the default timeouts (15 min idle / 8 h absolute / 5 min
  MFA-pending), whether the admin API should run as a separate deployment or host (ROADMAP #6),
  and the admin origin once the domain is chosen (#2).
