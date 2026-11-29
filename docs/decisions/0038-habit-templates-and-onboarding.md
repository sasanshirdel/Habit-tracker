# ADR-0038: Habit templates and guided onboarding — static versioned library, atomic batch add, skippable questionnaire

- **Status:** Accepted (P3-10)
- **Date:** 2026-11-29

## Context

Backlog P3-10 (#40), the last Phase 3 item. PRD §3.1 "Habit Templates": a library with categories
(Health, Fitness, Learning, Productivity, Mindfulness, Finance, Personal Development,
Relationships), customisable before adding; "Guided Onboarding": an optional questionnaire that
helps new users pick initial habits and a realistic starting routine, without excessive setup
steps. Seeds must contain no personal data; copy must exist in English and Persian.

Already in place: `habitCreateSchema` and `POST /habits` (all six types, ADR-0032), categories with
case-insensitive unique names (`citext`), the create/edit dialog with shared validation
(ADR-0035), the phone layout (ADR-0036) and check-in idempotency by client `operationId`
(ADR-0031). User preferences (ADR-0024) have no field that could record onboarding.

## Decision

### 1. Templates are versioned, code-defined static data — no table

`@habit/shared-validation/src/habit-templates.ts` holds `HABIT_TEMPLATE_CATEGORIES` (the PRD's 8
categories, each with an icon, colour and an en + fa name) and `HABIT_TEMPLATES` (29 templates:
Health 4, Fitness 5, Learning 4, Mindfulness 3, Productivity 4, Finance 3, Personal development 3,
Relationships 3) with `HABIT_TEMPLATES_VERSION = 1`. A template carries exactly what
`habitCreateSchema` needs — type, schedule, target, grace days, colour, icon, suggested time — plus
`effort` (1–3) and `starter` (offered by onboarding) and its copy per language (name, description,
unit). `habitTemplateCreateInput(template, locale)` turns it into a `POST /habits` body. Unit tests
parse **every template in both languages** with `habitCreateSchema`, check Persian copy is Persian,
units exist in both languages together, ids are unique, 3–6 templates per category, and that no
seed contains an email, URL or long digit run (no personal data).

Why not a table: the library is product content, identical for every user, changes only with a
release, and must be reviewed with the code (and its translations); a table would need a seed
migration per change and an admin UI that does not exist yet. The admin "Content and Templates"
area (PRD §3.15) can move it to the database later; the version number lets clients and caches tell
editions apart. Persian copy is written, not translated word for word (e.g. "In bed by 11" →
«خواب تا ساعت ۱۱», "Reach out to someone" → «احوال‌پرسی»).

### 2. API: a read for the library, an atomic batch for adding

- `GET /api/v1/habit-templates` — the whole library in both languages (`{ version, categories,
templates }`), signed in only (protected by default, ADR-0019), `Cache-Control: private,
max-age=3600` (static, no personal data; overrides the API's default `no-store`). Locale is not
  a parameter: the payload is small (~25 KB) and a client switching language needs no refetch.
  The web bundles the same module and does not call it (instant, offline); the endpoint exists for
  other clients (mobile, Phase 9) and keeps the contract in OpenAPI.
- `POST /api/v1/habits/from-templates` — `{ operationId, items: [{ habit, categoryName?,
templateId? }] }`, 1–10 items, each `habit` a full `habitCreateSchema` body as the user customised
  it. In **one transaction**: the user's category list lock, then for each distinct `categoryName`
  the user's category of that name (case-insensitive, `citext`) or a new one at the end of the
  list (coloured like its first habit); then the habit list lock and every habit with consecutive
  positions through `createHabitIn` (the repository's create, extracted to run inside a caller's
  transaction; first schedule version, audit entry). All or nothing: an invalid item → 400, a
  `habit.categoryId` that is not the caller's → 404, nothing written. CSRF, class `default`,
  owner-scoped. Response 201 `{ habitIds, categoriesCreated, replayed }`.
- **Idempotent by `operationId`**: a receipt row in the new table `habit_batch_operations`
  (`user_id`, `operation_id` unique per user, SHA-256 of the validated items, the created ids,
  categories created) is written in the same transaction; a retry with the same body answers the
  stored result with `replayed: true` (even if a habit was deleted since), a different body → 409
  `IDEMPOTENCY_KEY_REUSED`, concurrent retries resolve on the unique index. Receipts hold ids only
  (no user text), are not part of the data export (they describe requests, not content; the habits
  they point to are exported) and are erased with the account (`ON DELETE CASCADE`). Migration
  `20261129090000_habit_batch_operations` is additive (one table).

Why a batch instead of N `POST /habits` from the client: onboarding adds 3–5 habits and their
categories; client-side sequences can half-fail (habits without their category, duplicates on
retry). One atomic, idempotent request keeps the user's list consistent and makes a double tap
harmless. Single templates from the library use the same route, so "file under this category name"
works without a separate category request.

### 3. Web: library dialog → the existing habit dialog, prefilled

"Browse templates" (header of the habits screen, the empty state, and full width below `md`) opens
a dialog (full screen on phones): category chips (toggle buttons with `aria-pressed`), a search box
(name + description; case-insensitive, Arabic ي/ك folded to Persian ی/ک, ZWNJ ignored), and a card
per template with its schedule in words. Choosing a card opens the **existing habit dialog** in a
`template` mode, every field prefilled and editable; the category select preselects the user's
category of the template's category name, or offers "Health (new category)". Saving sends one item
to `POST /habits/from-templates`. No new route (`/habits/templates` was not needed: the library is
an action of the habits screen, not a destination).

### 4. Onboarding: in place of the empty habits screen, skippable, never blocking

While the user has **no active habits** (and the matrix is not filtered), the habits screen shows
a four-step card instead of the empty state: (1) focus areas (any of the 8 categories, at least
one), (2) time per day — a few minutes / ~15 minutes / 30+ minutes → 3 / 4 / 5 habits of effort ≤
1 / 2 / 3, (3) usual time of day (morning 07:30 / evening 20:30 / it varies), (4) the proposed
starter routine — each habit can be unticked or renamed — and "Add N habits" (one batch request,
filed under the localized category names). `proposeStarterRoutine` (shared, pure, tested for every
combination) takes `starter` templates of the chosen areas round-robin within the effort cap,
tops up from easy starters when the areas offer too few, and gives each habit the answered time
unless the template has its own (a bedtime stays 23:00). "Skip for now" is on every step and Back
on steps 2–4; nothing else on the screen is disabled meanwhile.

**Not nagging without a schema change:** skipping or finishing stores `habit:onboarding` in
`localStorage`, and onboarding is only ever offered on the empty screen, so it disappears for good
as soon as the user has a habit. A user who skips on one device may see it once more on another
device while still having no habits — accepted as harmless (owner decision #28.4). No preference
field, migration, export or deletion handling is needed.

### 5. Accessibility and layout

Questions are `fieldset`/`legend` groups of native checkboxes and radios (keyboard and screen
reader semantics for free) inside ≥ 44 px labels; progress "Step 2 of 4" with locale digits; logical
CSS only, so RTL mirrors; dialog and cards respect reduced motion; light and dark use the existing
tokens. Playwright checks 360 px (fa) for sideways scroll and 44 px targets.

## Consequences

- One additive table (receipts) and two routes; the template data ships in the shared package
  (~25 KB in the habits route bundle).
- Template changes are code changes, reviewed with both languages; bump `HABIT_TEMPLATES_VERSION`.
- Onboarding state is per device; a server-side "onboarding completed" can be added with the
  Phase 6 profile/insights work if product wants it.
- Tests: shared unit tests (every template × locale against `habitCreateSchema`, routine proposal
  for every answer combination, batch schema), API unit (library ⇄ OpenAPI schema, request hash),
  API integration (session/CSRF, library, atomic batch with categories by name, idempotency incl.
  concurrent retries, validation, cross-user isolation, account purge), component tests (filter,
  search, customise prefill + submit, questionnaire steps, skip), Playwright journeys in en and fa
  and at 360 px.

## Owner decisions (ROADMAP "Outstanding decisions" #28)

1. Template library is static, versioned code data (no table, no admin editing) until the admin
   content area.
2. Batch add `POST /habits/from-templates` (≤ 10 items, all or nothing, idempotent receipts not
   exported).
3. Starter routine sizes 3 / 4 / 5 by time budget; morning 07:30, evening 20:30 suggestions.
4. Onboarding shown only while there are no active habits; skip/finish remembered per device
   (`localStorage`), no server field.
5. Template copy (29 templates, en + fa) to be reviewed by the owner / a native Persian editor.
