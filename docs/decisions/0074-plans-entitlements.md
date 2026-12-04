# ADR-0074: Plans, immutable plan versions, prices and entitlements — no payment provider

- **Status:** Accepted
- **Date:** 2026-12-04
- **Backlog:** P9-01 (#77). Builds on P2-01 (identity, ADR-0016) and the data export / deletion
  rules of ADR-0025. Feeds P9-02 (#78, enforcement), P9-03 (#79, subscription lifecycle) and
  P9-08 (#84, pricing page and billing portal).
- **Owner questions:** ROADMAP decision #64 (all choices below are interim and reversible).

## Context

PRD §3.14 asks for a commercial SaaS from the start: Free, Pro Monthly, Pro Annual and an optional
Lifetime plan whose "names, prices, limits and entitlements must be configurable", a centralized
entitlement service, separate prices per currency (IRR / Toman for Iran, USD for international) in
integer minor units with no silent conversion, and — later — Iranian and international payment
providers behind an adapter. #77 asks for the model: Plan, PlanVersion, PlanPrice, PlanEntitlement,
money in minor units, seeds for Free/Pro, and that "changing a plan creates a new version without
affecting existing subscribers unexpectedly"; only admins with `plans.write` may change plans.

The owner has **not chosen a payment provider** (decision #4), and there is no admin identity or
RBAC yet (Phase 10). AI usage already has interim per-user quotas (ADR-0062), the same for
everyone "until plans and entitlements exist".

## Decision

1. **Five tables** (migration `20261226090000_plans_entitlements`, text columns with CHECKs rather
   than Postgres enums):
   - `plans` — stable `key` (`free`, `pro`; `^[a-z][a-z0-9_]{1,31}$`), `names` JSONB
     `{"en", "fa"}` (1..60 each, CHECK), `sort_order`, `active`. Names live in the database, not in
     message catalogs, so a plan can be renamed without a deploy.
   - `plan_versions` — `version` 1, 2, … per plan, `status` `draft` → `published` → `retired`
     (CHECK ties `published_at` / `retired_at` to the status), `notes`; **at most one published
     version per plan** (partial unique index).
   - `plan_entitlements` — per version, `key` + `kind` `boolean` (`bool_value`) or `limit`
     (`limit_value` BIGINT ≥ 0, **NULL = unlimited**); unique per version.
   - `plan_prices` — per version, `currency` `IRR` | `USD`, `amount_minor` BIGINT ≥ 0, `interval`
     `month` | `year` | `lifetime`, `active`, `placeholder` (CHECK: a placeholder is never active),
     nullable opaque `external_ref` reserved for a future provider (no vendor ids, no vendor
     columns); unique per version × currency × interval.
   - `user_plan_assignments` — `user_id` (FK, cascade), `plan_version_id` (FK, restrict),
     `status` `active` | `trial` | `canceled` | `expired`, `source` `default` | `admin` |
     `future_provider`, `starts_at`, `ends_at` (> start; required for a trial); at most one
     `active`/`trial` row per user (partial unique index).
2. **Pro Monthly / Pro Annual are one `pro` plan with two price intervals**, not two plans: they
   grant the same entitlements and differ only in billing period. Lifetime is an interval, so it
   needs no new table when the owner wants it.
3. **Immutability by trigger.** A published or retired version never changes except `published →
retired`, and is never deleted; its entitlements cannot be inserted, changed or deleted; its
   prices' currency, amount and interval are frozen, while `active` / `placeholder` /
   `external_ref` may change (offering or withdrawing a price is not a plan change). Drafts are
   freely editable and deletable (children cascade). A draft can never be assigned (trigger).
   `PlanCatalogService.createDraftVersion` builds the next version from scratch (nothing copied
   implicitly) and `publishVersion` retires the previous published version in the same
   transaction. **Users assigned to a version keep it** after a new one is published; moving them is
   an explicit later action (P9-03).
4. **Default plan without a backfill.** No assignment in force = the current published version of
   `free` (`DEFAULT_PLAN_KEY`). No row is written for free users, so changing the free plan applies
   to every user without an assignment at once — that is the intended meaning of "the free plan".
   If no published `free` exists, everything resolves **closed** (`false` / limit `0`).
5. **Resolution** (`entitlements.ts`, pure, unit-tested): the assignment in force at `now` —
   `active` / `trial` between `starts_at` and `ends_at` (open-ended when null); `canceled` keeps its
   plan until `ends_at` (cancel at period end; with no end it is over); `expired` never; several in
   force → latest start, then latest created — then its version's entitlements. Every key of
   `ENTITLEMENT_DEFINITIONS` is always present; a missing key or one stored with the wrong kind
   resolves closed; unknown stored keys are ignored. `EntitlementService.resolve(userId)` reads it;
   `forRequest(principal, userId)` memoises one resolution per request (a `WeakMap` keyed by the
   request principal); `UserEntitlements.can(key)` / `limit(key)` / `allowsAnother(key, current)`
   are typed by key kind.
6. **Entitlement keys** (from PRD §3.14): `habits.active.max`, `goals.active.max`, `ai.coach`,
   `ai.monthly_requests`, `ai.monthly_tokens`, `analytics.advanced`, `journal.advanced`,
   `planning.advanced`, `integrations`, `export.advanced`, `accountability`. The personal-data
   JSON export is a right, not an entitlement, so it is never gated (`export.advanced` is for richer
   formats later).
7. **Interim seed** (in the migration between `seed:begin` / `seed:end`, idempotent upserts by key;
   children only while version 1 is a draft, then published; mirrored by `PLAN_CATALOG_SEED`, kept
   equal by tests): **free** — 10 active habits, 3 active goals, AI coach on with 1,000 requests and
   1,000,000 tokens a month (the ADR-0062 interim limits, so wiring them later changes nothing for
   anyone), every advanced feature off; **pro** — unlimited habits and goals, 5,000 requests and
   5,000,000 tokens, every feature on. Prices for pro only: USD 4.99 / month and 39.99 / year, IRR
   3,000,000 / month and 30,000,000 / year — **all placeholders, inactive and hidden**.
8. **Money.** Integer minor units of one currency, never converted or mixed. **IRR is stored in
   rials** (no minor unit, `PLAN_CURRENCY_MINOR_DIGITS.IRR = 0`); Toman is a presentation (÷ 10)
   for the pricing UI (P9-08). USD in cents.
9. **API** (read-only, signed-in, `default` rate-limit class): `GET /plans` — active plans with a
   published version, their entitlements and **offered** prices only (active, not placeholder);
   `GET /account/plan` — the caller's plan and version (or the free default), assignment (or
   null), every entitlement, and the active habit and goal counts. **No purchase, checkout or plan
   write route.**
10. **No enforcement yet.** #77 is the model; no route checks an entitlement (P9-02, #78). The AI
    quotas of ADR-0062 keep their configuration until P9-02 reads them from here.
11. **Who may change plans.** `plans.write` belongs to the admin RBAC of Phase 10, which does not
    exist; we do not invent admin auth. Until then the catalog changes only through
    `PlanCatalogService` from reviewed code (tests, a migration or a reviewed script), and database
    triggers protect published versions whatever the caller.
12. **Privacy.** The catalog tables are system data (allow-listed in the privacy test, not
    exported). `user_plan_assignments` has a direct user FK with `ON DELETE CASCADE` and is exported
    in a new `billing` section (`planAssignments`: plan key, version, status, source, dates). No
    payment or card data exists anywhere.

## Alternatives considered

- **Mutable plans with an audit log** — simpler, but an edit would silently change what existing
  users have; rejected by the acceptance criterion.
- **Separate `pro_monthly` / `pro_annual` plans** — duplicates entitlements and makes "switch to
  annual" a plan change; rejected (decision 2).
- **A free assignment row for every user (backfill + on sign-up)** — explicit, but one more write
  per registration and a backfill for no information; the free fallback is equivalent. Revisit if
  P9-03 needs a row per user.
- **Entitlements as JSON on the version** — fewer rows, but no per-key CHECKs or uniqueness;
  rejected.
- **Public `GET /plans`** — the pricing page will need it signed out; deferred to P9-08 with a
  route-guard review.
- **Vendor price ids / a provider table now** — rejected by the owner constraint: no provider.

## Consequences

- P9-02 can enforce with one read per request (`forRequest`) and typed keys; P9-03 adds lifecycle
  transitions on `user_plan_assignments` (`future_provider` is reserved for it).
- Changing a limit is "draft a new version, publish"; users on the old version need an explicit
  migration step (owner decision on how and when).
- The placeholder values must be replaced before any price is shown (decision #64).
