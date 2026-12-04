# ADR-0075: Entitlements enforced server-side — feature guard, count limits in the write transaction, AI quotas from the plan

- **Status:** Accepted
- **Date:** 2026-12-04
- **Backlog:** P9-02 (#78). Builds on P9-01 (#77, ADR-0074: plans, versions, entitlements,
  `EntitlementService`) and the AI usage limits of ADR-0062.
- **Owner questions:** ROADMAP decision #65 (all choices below are interim and reversible).

## Context

ADR-0074 modelled plans and their typed entitlements (PRD §3.14) and resolved them per user, but
nothing enforced them: any user could create unlimited habits and goals and use the AI coach,
whatever their plan. #78 asks for one central entitlement service, enforced on the server (the
frontend is never the authority), with clear errors, and no way around it through a second path
(templates, the AI's tools, restore, parallel requests).

The owner has **not chosen a payment provider**. Nothing here may add a vendor, a checkout, a
charge or a dependency. The free/pro limits seeded by P9-01 are placeholders (decision #64 item 4),
including what happens to existing users who are already above a free limit.

## Decision

1. **One service, two checks.** `EntitlementService` (module `billing`) resolves the user's plan
   (ADR-0074) and exposes `assertFeature(userId, key)` (403 `ENTITLEMENT_REQUIRED`) and
   `assertWithinLimit(userId, key, current)` (403 `ENTITLEMENT_LIMIT`). The pure checks live in
   `entitlement-enforcement.ts`; no module reads `plan_entitlements` itself.
2. **Feature flags by guard.** `@RequiresEntitlement(key)` on a route or controller refuses with
   403 `ENTITLEMENT_REQUIRED` before the handler runs, using the per-request resolution
   (`forRequest`, one database read per request). Applied: `ai.coach` on the AI coach message
   routes, goal breakdown and week planning (the routes that call the AI).
3. **Count limits inside the write transaction.** `enforceActiveLimitIn(tx, userId, key)` runs in
   the same transaction that adds the item: it takes a per-user, per-key
   `pg_advisory_xact_lock` (taken **after** the caller's own locks, so lock order stays the same
   everywhere), resolves the plan **in the transaction**, counts the user's active items **in the
   transaction** (so items the same transaction already added count) and refuses with 403
   `ENTITLEMENT_LIMIT` when one more would pass the limit. Parallel requests for the last slot
   serialise on the lock: exactly one wins (integration-tested). An unlimited plan skips the count.
   - `habits.active.max` (active = not archived, not deleted): in `createHabitIn`, so POST
     `/habits`, the template batch (`/habits/from-templates`, all or none — one refusal rolls back
     the whole batch) and the AI `create_habit` tool share one check; and on restore from archive.
   - `goals.active.max` (active = not archived, not deleted, status not `completed` / `abandoned`):
     POST `/goals` with an open status, restore from archive, and PATCH when it reopens a
     completed or abandoned goal.
   - The same counters feed `GET /account/plan`, so the numbers a client shows are the numbers the
     server enforces.
4. **Error shape.** Both codes are 403 with `details { key, limit, current }` (`limit` / `current`
   `null` for a feature flag): OpenAPI components `EntitlementErrorDetails` and
   `EntitlementForbiddenError` on the habit and goal routes that enforce a limit; the AI routes'
   `AiCoachForbiddenError` adds `ENTITLEMENT_REQUIRED`. Both codes are in the shared `API_ERROR_CODES` list with fa/en messages.
   The web offline queue treats them as permanent (`fail`, never retried with backoff).
5. **AI monthly quotas from the plan.** `AiGateway` reads `ai.monthly_requests` and
   `ai.monthly_tokens` from the user's plan; the env values `AI_QUOTA_MONTHLY_*` now apply only
   when the plan sets no limit (unlimited). Daily limits and the global budget stay env-driven
   (ADR-0062). The seeded free plan (1,000 requests, 1,000,000 tokens) equals the ADR-0062
   defaults, so free users see no change; pro gets the pro values.
6. **Grandfathering (interim).** Only _adding_ an active item is checked. Reading, editing,
   archiving and deleting are never checked, so a user already above a limit (from before P9-02,
   or after a plan change) keeps and can use everything — they just cannot add more until they are
   under the limit. **Undelete is never refused** (undoing a mistake must not be blocked by a
   plan), even if it takes the user above the limit.
7. **Not gated yet.** The six other boolean keys (`analytics.advanced`, `journal.advanced`,
   `planning.advanced`, `integrations`, `export.advanced`, `accountability`) are resolved and
   reported but gate nothing: what each covers is a product decision (ROADMAP #65).
8. **No migration, no dependency, no payment code.** Tests that need more than the free limits
   give their user the seeded `pro` plan directly in the database (integration helper
   `assignPlan`; browser-suite helper `e2e/browser/plans.ts`, test-runner side only). No endpoint
   lets a client choose or change its plan.

## Alternatives considered

- **Count in the service, outside the transaction** — simpler, but two parallel creates can both
  see "9 of 10" and make 11. Rejected; the count and the insert share a transaction and a lock.
- **A database trigger or CHECK on the count** — enforces even raw SQL, but the limit depends on
  the plan resolution (assignments, fallback, unlimited) and the error would lose
  `{key, limit, current}`. Rejected for now.
- **Read-only above the limit** instead of grandfathering — stricter, but would lock users out of
  existing data on a plan change. Left to the owner (#64 item 4).
- **Gate undelete like restore** — consistent, but turns an undo into a paywall. Rejected
  (interim).

## Consequences

- Every new path that adds an active habit or goal must go through `createHabitIn` /
  `enforceActiveLimitIn`; every AI route must carry `@RequiresEntitlement('ai.coach')`.
- Changing a limit is a new plan version (ADR-0074); users follow it at once (free fallback) or
  when moved (assigned).
- Fixtures above the free limits run on pro; the browser 40-habit budget test does so through a
  test-side database helper.
- Follow-ups: the pricing page / upgrade prompts (P9-08) read the 403 details; the remaining
  boolean keys get their gates when the owner decides their scope.
