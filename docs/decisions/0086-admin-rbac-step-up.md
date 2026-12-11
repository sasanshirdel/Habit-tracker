# ADR-0086: Admin RBAC — permission catalogue, role matrix, deny-by-default declarations, step-up re-authentication, admin management

- **Status:** Accepted (P10-04; owner questions open, ROADMAP decision #76)
- **Date:** 2026-12-12
- **Backlog:** P10-04 (#90). Builds on ADR-0083 (admin identity, `admin_role`, admin guard levels),
  ADR-0084 (`AdminMfaService`: TOTP, lockout, session rotation on MFA), ADR-0085 (enrolment token,
  append-only `admin_audit_events`, identity advisory lock). Implements SECURITY.md §3 and §4 for
  the admin API.

## Context

P10-01 stored one of the six PRD §4.3 roles on every admin identity but enforced none: after MFA
every admin route was open to every admin. PRD §4.3–4.5 and SECURITY.md §3 ask for fine-grained
permissions behind Nest guards and decorators, least privilege (Super Admin is not the default for
staff), a role × endpoint test matrix, and SECURITY.md §4 asks for fresh re-authentication before
sensitive operations (MFA settings, payment credentials, security settings, creating / promoting
privileged admins, critical billing configuration). The later Phase 10 items (audit viewer,
dashboard, users, billing, AI, content, support, system) all need the same mechanism. There is no
way yet to add a second admin: P10-02 creates only the Owner, from the CLI.

## Decision

1. **Permission catalogue in the platform.** `apps/api/src/common/auth/admin-permissions.ts` lists
   29 permissions — `admins.*`, `audit.read`, `dashboard.read`, `users.*`, `plans.*`,
   `subscriptions.*`, `payments.*`, `coupons.*`, `ai.*`, `content.*`, `support.tickets.*`,
   `system.*` — each with `stepUp` and `ownerOnly` flags. It names the permissions of P10-05 …
   P10-12 already, so their routes only declare them; a permission no route declares grants
   nothing. It lives in `common/` so any module's admin controller can declare permissions without
   importing the admin module (ADR-0006, ADR-0016).
2. **Role matrix as data** (`modules/admin/admin-rbac.ts`), unit-tested against a hand-written
   expected matrix: **Owner** holds every permission (also ones added later); **Super Admin** every
   permission except the owner-only ones (`admins.roles.change`, `system.security.write`);
   **Billing Admin** dashboard, `users.read`, plans, subscriptions, payments read + refund, coupons
   — **not** `payments.providers.write` (payment credentials are Owner + Super Admin only);
   **Support Admin** dashboard, `users.read` / `users.suspend` / `users.support_access`,
   `subscriptions.read`, support tickets, `content.read`; **Content Admin** dashboard and content;
   **Read-Only Analyst** aggregates only — `dashboard.read`, `plans.read`, `coupons.read`,
   `ai.read`, `content.read`, **no `users.read`**. An unknown role holds nothing (fail closed).
3. **Declarations, deny by default.** `@RequireAdminPermission(p)` declares the one permission a
   route needs; `@AdminSelfService()` marks a route about the signed-in admin's own account (session,
   own MFA factors, step-up) that any role may use; `@RequireAdminStepUp()` adds step-up to a route
   whose permission alone does not need it (own recovery-code regeneration and TOTP removal). The
   admin authenticator reads the declaration on every request: none at the `mfa` level → 403
   `ADMIN_PERMISSION_DENIED`; role without the permission → 403 `ADMIN_PERMISSION_DENIED`. The role
   is read from the database on every request, so a role change or disable applies at once. A
   start-up check (`admin-route-declarations.ts`, runs in every test that boots the app) refuses to
   start when an `mfa`-level admin route declares nothing or a route below that level declares a
   permission or step-up; the route-guards inventory test pins every admin route's declaration.
4. **Step-up.** A step-up permission (or `@RequireAdminStepUp()`) needs the later of
   `mfa_verified_at` and the new `admin_sessions.reauthenticated_at` within
   `ADMIN_STEP_UP_MAX_AGE_MINUTES` (1–15, default **5**); otherwise 403 `ADMIN_STEP_UP_REQUIRED`.
   `POST /api/v1/admin/auth/step-up { code }` (`@AdminSelfService()`, rate-limit class `admin-mfa`,
   the P10-03 per-admin lockout) accepts **TOTP only** — recovery codes are for losing the
   authenticator, not for routine re-authentication — and **rotates the session token** (old row
   `rotated`, same sign-in time and hard end; new cookie and CSRF token). Success and refusal are
   audited (`admin.auth.step_up`). `GET /admin/auth/session` returns the role's `permissions` and
   `stepUpExpiresAt`.
5. **Admin management** under `/api/v1/admin/admins`: `GET` (`admins.read`), `POST invitations`
   (`admins.invite`, step-up) creates a `pending`, password-less identity and an enrolment token
   (ADR-0085 enrolment flow, default and maximum **30 min**), `POST :id/invitation` re-issues it for
   a still-pending identity and **voids earlier tokens**, `PUT :id/role` (`admins.roles.change`,
   **Owner only**, step-up), `POST :id/disable` / `:id/enable` (`admins.disable`, step-up).
   Hierarchy: an admin acts only on identities, and grants only roles, **strictly below** their own
   rank (Owner 100, Super Admin 80, Billing / Support / Content 50, Analyst 10); **no HTTP route
   grants `owner`** (no ownership transfer); only an Owner touches an Owner, and no change may leave
   zero active Owners (409 `ADMIN_LAST_OWNER`). Escalation → 403 `ADMIN_ROLE_ESCALATION`; address
   already an admin → 409 `ADMIN_EMAIL_IN_USE`; wrong state → 409 `ADMIN_STATE_CONFLICT`. Every write
   runs in one transaction under the same advisory lock as the owner bootstrap, re-reads the actor
   inside it, and is audited (`admin.admins.invited` / `invitation_reissued` / `role_changed` /
   `disabled` / `enabled`, success and refusal; never the token). **Disabling revokes the
   identity's open sessions** (new revocation reason `admin_disabled`, so re-enabling never revives
   them) and voids its unspent enrolment tokens. **Interim:** the invitation token is returned in
   the API response (shown once) for the inviter to hand over — there is no email provider yet.
6. **Migration** `20270110090000_admin_rbac_step_up` (additive): `admin_sessions.reauthenticated_at`
   (nullable; CHECK: only after MFA and never before `mfa_verified_at`) and the enum value `admin_disabled`. New error codes
   `ADMIN_PERMISSION_DENIED`, `ADMIN_STEP_UP_REQUIRED`, `ADMIN_ROLE_ESCALATION`, `ADMIN_LAST_OWNER`,
   `ADMIN_EMAIL_IN_USE`, `ADMIN_STATE_CONFLICT` (fa/en). New env var `ADMIN_STEP_UP_MAX_AGE_MINUTES`.
   No new dependency.

## Alternatives considered

- **Permissions stored in the database** (role / permission tables editable from the admin app):
  flexible, but an editable matrix is itself a privilege-escalation surface and needs its own
  audit and UI; a reviewed code change with a unit-tested matrix is enough until custom roles are
  asked for.
- **A library (CASL, accesscontrol):** attribute-based rules are not needed yet; a 29 × 6 matrix
  and one guard are smaller to review. Resource scope (e.g. purpose-bound support access) arrives
  with P10-07.
- **Recovery codes for step-up:** rejected — they are single-use emergency credentials; spending
  them on routine actions would exhaust them and blur their audit meaning.
- **Step-up without rotation:** simpler, but a privilege change of a session should rotate its
  token (SECURITY.md §5), as MFA completion already does.
- **Emailing invitations:** no email provider is chosen (decision pending); returning the token
  once to the step-up-verified inviter is the interim.

## Consequences

- Every new admin route must declare a permission or the app refuses to start; the route-guards
  test and the RBAC unit test must be updated in the same change as the catalogue.
- Sensitive admin actions need a TOTP code at most 5 minutes old; the P10-06 admin UI must handle
  `ADMIN_STEP_UP_REQUIRED` with a re-authentication prompt.
- Follow-ups: passkeys for step-up (decision #74), Owner transfer, emailed invitations, request
  context on audit rows and a viewer (P10-05), resource-scoped checks (P10-07). Owner questions:
  ROADMAP decision #76.
