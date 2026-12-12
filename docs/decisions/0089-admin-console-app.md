# ADR-0089: Admin console app (`apps/admin`) — shell, sign-in, MFA, step-up, admins and audit viewer

- **Status:** Accepted (part 1 of P10-06; dashboard metrics are part 2)
- **Date:** 2026-12-12

## Context

PRD §4 asks for an isolated super-admin with mandatory MFA (passkey for the Owner, TOTP and
recovery codes as fallback), role-based permissions, step-up re-authentication for sensitive
actions and an audit trail. The admin API exists (ADR-0083 … ADR-0088): sign-in, TOTP / recovery
codes / passkeys, token enrolment, RBAC with 29 permissions and step-up, the audit viewer API.
There is no user interface for any of it. ADR-0005 §4 and ARCHITECTURE §1–§2 place the admin UI in
a **separate Next.js app (`apps/admin`) on its own origin**, and backlog P10-06 says the same
("apps/admin on separate origin"). Decision #73 (2) leaves the production admin host / deployment
to the owner.

## Decision

1. **A separate app, not a route group in `apps/web`.** `apps/admin` (`@habit/admin`) is its own
   Next.js 16 App Router app (port 3100 locally, the `ADMIN_CORS_ORIGINS` example), built, linted,
   type-checked and tested by the existing `pnpm -r` steps, with its own route tests under
   `next start` in CI (`pnpm --filter @habit/admin test:e2e`). The architecture rules allow it
   `shared-types`, `shared-validation`, `localization` and `ui` — never `@habit/web` or the API
   (apps never import apps, ADR-0016). Its small API client is its own code in the web client's
   style. Separate origin ⇒ separate cookies, storage, service-worker scope and CSP: a customer XSS
   cannot reach the console, and the console never shares a cookie with the customer app.
2. **Same stack, no new dependency.** Next.js 16.4.6, next-intl 4.16.0, React 19.3.1, Tailwind
   4.3.5, `@habit/ui` (shadcn/ui on Radix), the Inter / Vazirmatn fonts — every one at the exact
   version `apps/web` already pins. No React Query (a handful of screens load with plain effects).
3. **Passkeys on the platform API only.** The browser side of WebAuthn is ~150 lines over
   `navigator.credentials` (`lib/webauthn/webauthn.ts`): base64url ↔ binary for the server's
   L3 JSON options and the credential's JSON. `@simplewebauthn/browser` is **not** added (it would
   be a new dependency for code this small; the server stays the only WebAuthn verifier, ADR-0088).
   Cancel / timeout / unsupported browser map to localized errors.
4. **Session and CSRF.** The API's `__Host-admin_session` cookie (HttpOnly, Secure, SameSite=Strict,
   host-only on the API host) travels with `credentials: 'include'`; the console stores nothing in
   web storage or readable cookies. The admin CSRF token lives in memory only, taken from the
   bodies of sign-in, session, MFA, passkey and step-up responses (each rotation brings a new one);
   a 403 `CSRF_FAILED` re-reads it once from `GET /admin/auth/session`. The admin API must be
   same-site with the console (e.g. `admin.example.com` → `api.example.com`, or
   `localhost:3100` → `localhost:4000`), or SameSite=Strict withholds the cookie.
5. **Screens (part 1).** `/{locale}/sign-in` (password → passkey / authenticator code / recovery
   code), `/{locale}/enrol` (single-use token from the link's `#token=` fragment, removed from the
   address bar at once → password → TOTP secret and `otpauth` URI → code → recovery codes shown
   once), and behind the session gate: overview (session facts; metrics are part 2 and the page
   says so instead of showing numbers), admins (`admins.read`; invite / new link `admins.invite`,
   disable / enable `admins.disable`, role change `admins.roles.change`), audit log (`audit.read`;
   action / outcome / UTC-day filters, keyset "load more"), my security (MFA status, passkeys list /
   add / remove, new recovery codes). Invitation links put the token in the fragment
   (`/{locale}/enrol#token=…`), never in a query string, and are shown once.
6. **Permissions are UX only.** The navigation lists a section only when `GET /admin/auth/session`
   returns its permission; a gated path the role cannot open renders "no access" instead of the
   page. The API still decides every request (deny by default, ADR-0086).
7. **Step-up prompt.** Every sensitive call runs through `withStepUp(action)`: on 403
   `ADMIN_STEP_UP_REQUIRED` a dialog asks for an authenticator code or a passkey
   (`POST /admin/auth/step-up`), then the action runs once more; closing the dialog cancels it. The
   console never pre-judges the window: the server's answer decides.
8. **Headers.** Per-request nonce CSP (as ADR-0011, stricter: `base-uri`, `frame-src`,
   `worker-src`, `manifest-src` all `'none'`, `connect-src` only self + the admin API origin from
   `NEXT_PUBLIC_ADMIN_API_BASE_URL`), plus on every response `X-Robots-Tag: noindex, nofollow,
noarchive, nosnippet, noimageindex`, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
   `X-Frame-Options: DENY`, `Cross-Origin-Resource-Policy: same-origin`, HSTS, and a
   Permissions-Policy that disables everything but `publickey-credentials-get/create=(self)`;
   `<meta name="robots" content="noindex, nofollow, …">` and a `robots.txt` that disallows `/`. No
   service worker, no manifest, no analytics.
9. **i18n.** next-intl with its own `en` / `fa` catalogues in `apps/admin/lib/i18n/messages`
   (identical keys and ICU arguments, tested; every `ADMIN_*` API error code localized), RTL via
   `dir`, logical CSS only (guard test + shared ESLint rule), design tokens only. Its locale
   cookie is `ADMIN_LOCALE` (SameSite=Strict). Times are shown in UTC with the zone named.
10. **Config.** One new public variable, `NEXT_PUBLIC_ADMIN_API_BASE_URL` (inlined at build time,
    never a secret; unset ⇒ same origin `/api/v1` behind a reverse proxy, with a build warning).
    The console holds no secret of any kind.

## Alternatives considered

- **A route group in `apps/web` (`/admin/*`).** Less code, but the console would share the
  customer origin (cookies, storage, CSP, service worker scope) — contrary to ADR-0005 §4 and the
  backlog item. Rejected.
- **`@simplewebauthn/browser` 14.1.0** (matching the server). Rejected for now: the conversions
  are small and unit-tested; revisit if WebAuthn extensions (PRF, large blob) are needed.
- **Playwright journey (sign-in → MFA → console) in this PR.** The browser suite starts one web
  app and one API without admin configuration; adding a second app, `ADMIN_CORS_ORIGINS`,
  `ADMIN_MFA_ENCRYPTION_KEY`, the bootstrap CLI and a TOTP generator to it is its own change.
  Deferred to part 2 / P12-01 ("admin with dedicated owner account"); part 1 is covered by
  component tests (sign-in → TOTP / recovery → console, permission-gated navigation) and route
  tests under `next start`.

## Consequences

- Operators deploy a second Next.js app; its origin must be listed in `ADMIN_CORS_ORIGINS` and be
  on (or below) `ADMIN_WEBAUTHN_RP_ID`, and same-site with the API (decision #79).
- No QR code is drawn for the TOTP secret (it would need a QR dependency): the secret and the
  `otpauth://` URI are shown for manual entry / copy. Owner question (#79).
- **Part 2 of P10-06** (not built here): owner dashboard metrics — aggregate-only API endpoints
  guarded by `dashboard.read` (users, actives, registrations, paying, MRR/ARR, churn, conversion,
  payment success, AI usage / cost, health) with a metric-definitions document, fixtures and unit
  tests for the financial metrics; the overview page then shows them. Also the admin Playwright
  journey.
