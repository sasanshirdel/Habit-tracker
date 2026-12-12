# ADR-0091: Module switches and maintenance mode — one registry, cached status, global guard

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

PRD §3.15 (System Management) asks for feature flags and a maintenance mode that the owner
controls from the admin console. Backlog P10-12 (#98) also asks for job and error views; this ADR
covers part 1 only (switches and maintenance). The permissions exist already (`system.read`,
`system.flags.write`, `system.maintenance.write`; the writes need a fresh step-up — ADR-0086). Every
customer request must learn the current state cheaply, every API instance must agree within a
bounded time, and switching a product area off must never delete or change customer data.

## Decision

1. **One registry in `@habit/shared-types`** (`SYSTEM_MODULES` in `system.ts`): core modules
   `habits`, `check_ins`, `reminders`, `account` — always on, cannot be switched off — and optional
   modules `goals`, `tasks`, `planner`, `focus`, `journal`, `captures`, `reviews`, `wellbeing`,
   `insights` (insights, recommendations, experiments), `ai_coach`, `payments`, all **default on**.
   The API, the web app and the admin console all read this one list. Adding a key is backwards
   compatible; renaming or removing one needs a migration.
2. **Storage** — additive migration `20270114090000_system_flags_maintenance`: `feature_flags`
   (key → enabled; a module without a row is at its registry default, so applying the migration
   changes nothing) and the singleton `system_maintenance` (`id = 1`; fa / en notice ≤ 500
   characters, retry-after 60–86 400 s, `started_at` set exactly while enabled — all by CHECK).
   System data: no `user_id`, not exported, untouched by account deletion.
3. **Cached status** — `SystemStatusService` keeps one Redis key `<SYSTEM_CACHE_PREFIX>:status:v1`
   (default prefix `habit:sys`) with a **15 s TTL**, deleted after every admin write commits, so a
   change reaches every instance on its next request and a lost delete is bounded by the TTL.
   Redis slow (> 250 ms) or down → read PostgreSQL; PostgreSQL down too → the last snapshot this
   process read, else the registry defaults. **Fails open** on purpose: a broken settings read must
   not take the product down.
4. **Global `SystemAvailabilityGuard`**, after the rate limiter and before authentication:
   - admin routes (`/api/v1/admin/*`) are never affected;
   - during maintenance **every** other route answers 503 `MAINTENANCE` (fa / en notice and
     `retryAfterSeconds` in `details`, `Retry-After` header when set), except routes marked
     `@AvailableDuringMaintenance()` — health, `GET /api/v1/system/status`, payment webhooks and
     callbacks, email unsubscribe (pinned in the route-guards test);
   - a controller marked `@RequiresModule(key)` answers 503 `FEATURE_UNAVAILABLE`
     (`details.module`) while its module is off and runs nothing. `payments` marks only checkout and
     coupons: plans, subscription state, invoices, webhooks and callbacks keep working.
5. **Public status** — `GET /api/v1/system/status` (no session, rate-limited, served during
   maintenance) returns `{ maintenance, modules }` and nothing else. The web app reads it with
   TanStack Query (fresh for 15 s, refetched every 60 s and on any 503 `MAINTENANCE` /
   `FEATURE_UNAVAILABLE`), hides a switched-off module's navigation and pages (`ModuleVisible`,
   `SystemGate`) and shows a full maintenance screen in the user's language.
6. **Admin endpoints** (not in OpenAPI, ADR-0005): `GET /admin/system/modules`,
   `PUT /admin/system/modules/:key { enabled }` (core → 409 `SYSTEM_MODULE_LOCKED`, unknown key →
   400), `GET` / `PUT /admin/system/maintenance` (`enabled`, optional fa / en `message`, optional
   `retryAfterSeconds`). Every write runs under one transaction-scoped advisory lock and writes
   its audit record (`admin.system.module_changed` / `admin.system.maintenance_changed`, with
   before / after) in the same transaction.
7. **Admin console** — a System page (`/system`, `system.read`): one switch per module (core shown
   locked), maintenance toggle that asks for confirmation before turning on, fa / en notice and
   suggested wait; writes go through the step-up prompt.
8. **Background work is not gated**: reminders, notifications and other worker jobs keep running
   during maintenance and while an optional module is off (owner question, ROADMAP decision #81).

## Alternatives considered

- **Environment variables or a config file** — needs a redeploy per change and cannot be audited
  per admin; rejected.
- **A third-party flag service** (LaunchDarkly, Unleash, …) — a new dependency and data processor
  for fifteen booleans; per-user targeting and rollouts are not asked for.
- **In-process cache only** — instances could disagree for the whole TTL with no way to invalidate
  them; one shared Redis key is cheap and already a dependency.
- **Fail closed** when the status cannot be read — would turn a Redis + database incident into a
  full outage of every route; the database being down already fails those requests anyway.
- **Blocking only writes during maintenance** — smaller blast radius, but migrations and repairs
  usually need reads to stop too; kept as an owner question.

## Consequences

- One Redis read per customer request (a database read on a cache miss, at most once per 15 s per
  instance in steady state).
- Turning maintenance on signs nobody out, but every customer request (sign-in included) is refused
  until it is turned off; the admin console keeps working.
- A new product area must be added to the registry and its controllers marked with
  `@RequiresModule` to become switchable; the route-guards test lists every marked route.
- Follow-up (P10-12 part 2): queue / job dashboards and the error view; owner decisions #81.
