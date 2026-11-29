# ADR-0039: Goals — model, CRUD, types, priority, status, archiving

- **Status:** Accepted (P4-01)
- **Date:** 2026-11-30

## Context

Backlog P4-01 (#41), the first Phase 4 item. PRD §3.2 "Goal Management" lists goal types
(Personal, Professional, Financial, Health, Learning, Outcome-based, Process-based, Numeric, Custom)
and features: creation and editing, descriptions, start dates, target dates, priority, status,
measurable success criteria, milestones, progress tracking, historical progress, goal categories,
goal archiving, habit and task connections and progress visualisations. PRD §3.10: "Never share …
private goals by default". PRD §6 lists `Goal`, `GoalMilestone`, `GoalProgress`.

P4-01's scope is the goal itself: types, dates, priority, status, success criteria, categories and
archiving. Milestones, measurable progress and its history are P4-02 (#42); goal ↔ habit ↔ task
links are P4-03 (#43). No goals table or placeholder existed: ADR-0028 only reserved `goalId` on the
habit create/edit bodies (accepted only as `null`).

## Decision

### 1. One new module `src/modules/goals`, one additive table `goals`

Fields: `type` (enum of the nine PRD types), `custom_type` (1..40, exactly when `type = custom`),
`title` (1..200), `description` (≤ 2000), `success_criteria` (≤ 1000 free text), `target_value`
(`numeric(15,3)`, 0..999,999,999,999.999; required for `numeric` goals) and `target_unit` (≤ 24, only
with an amount), `start_date` / `target_date` (local `date`, target ≥ start), `priority`
(`low | medium | high | critical`, default `medium`), `status` (`not_started | in_progress | on_hold
| completed | abandoned`, default `not_started`), `visibility` (enum with the single value
`private`), `completed_at` (set exactly while `completed`), `version`, `archived_at`, `deleted_at`,
timestamps. Every cross-field rule is both a shared zod rule (`goalRuleIssues`) and a CHECK
constraint; text is normalised like habits (NFKC single-line labels, NFC multi-line text, no
control or bidi-override characters). `UNIQUE (id, user_id)` is the target for P4-02/P4-03's
composite foreign keys. The migration only adds four enum types and the table.

Measurable success criteria = free text plus an optional target amount and unit. The current value
and its history are P4-02 (progress entries), so nothing here stores progress.

### 2. Status is free; archive is separate

Any status may follow any other — the user decides where a goal stands, and reopening a completed
or abandoned goal is allowed. Only `completed_at` follows the status (pure `applyStatus`): set when
the goal becomes `completed`, kept while it stays completed, cleared when it leaves. Archiving is a
lifecycle state independent of status (a completed goal is typically archived later). Archived goals
are **read-only** (409 `GOAL_ARCHIVED`, new error code, en + fa) until restored; they can still be
deleted.

### 3. Categories: the user's existing (habit) categories, one list of life areas

`goals.category_id` references `habit_categories` through the composite key `(category_id,
user_id)`, so another user's category is refused by the database as well as by the service (404).
Deleting a category leaves its goals uncategorised: the foreign key is `ON DELETE SET NULL
(category_id)` (PostgreSQL 15+ column list), written by hand in the migration. Prisma cannot
express the column list, so `schema.prisma` declares the relation with `onDelete: SetNull`: the
referential action Prisma compares is the same, so `prisma migrate diff` reports no drift (a
relation left out would be reported as a removed foreign key), and `prisma validate` prints an
expected warning that `user_id` is required. Prisma Client does not emulate the action (foreign-key
relation mode), so only `category_id` is ever cleared, by the database. The habit-category delete rules (refused while active or
archived _habits_ use it) are unchanged. Rejected: a separate `goal_categories` table — a second
category list and CRUD UI for the same "life areas" (Health, Work, Finance…) the user already keeps;
the owner may still prefer it (ROADMAP #29).

### 4. API `/api/v1/goals` — the habits conventions (ADR-0032)

`GET /goals` (`state=active|archived|deleted`, filters `status`, `type`, `categoryId`|`none`, `sort=
priority|target_date|created`), `POST /goals`, `GET|PATCH|DELETE /goals/{goalId}`,
`POST /goals/{goalId}/archive|restore|undelete`. Owner-scoped: another user's, a missing and a
deleted goal all answer 404 (a test per route). Writes need the CSRF token; rate-limit class
`default`. Optional `expectedVersion` (body on PATCH, query elsewhere) → 409 `VERSION_CONFLICT`;
a write that changes nothing never conflicts; every write locks the row (`FOR UPDATE`). PATCH
re-checks the rules on the merged goal; leaving `custom` drops `customType`; clearing the amount
drops the unit. Soft delete restorable for 30 days, then the daily worker job
`goals.deleted-purge` (23:50 UTC) erases it (ADR-0026 scheduler). No reorder: the PRD asks for
priority and due dates, not a manual order.

The list is **not cursor-paginated**: it returns at most 500 goals (`truncated` says when there are
more), because sorting by priority/target date with keyset cursors over nullable enum/date columns
adds complexity no user needs at this size. Revisit if goal counts grow (ROADMAP #29).

### 5. Privacy, export, deletion

New goals are always `private`; `visibility` is not writable and nothing reads it yet. Phase 9
(accountability) adds values to the enum (`ALTER TYPE … ADD VALUE`, additive) and the sharing
rules. Goals are a section `goals` of the data export (archived and soft-deleted included) and are
erased with the account by `ON DELETE CASCADE` (ADR-0025); the privacy integration test enforces
both.

### 6. Web

`/{locale}/goals`: list cards (title → goal page, type and category, status and priority badges —
icon + text, never colour alone — target date in the user's calendar with days left / overdue),
filters (show active / archived / recently deleted, status, type, category, sort), empty states per
list, undelete in "Recently deleted". Create/edit dialog (react-hook-form + shared
`goalCreateSchema`, API field errors on their fields; full screen below `md`).
`/{locale}/goals/{goalId}`: header with badges and "Private", status select (immediate PATCH with
the version last seen), Edit, Archive/Restore, Delete (confirmation dialog opened by
`DialogTrigger`), sections about / success criteria + target / timeline / "coming soon" (milestones,
progress, links). Solar Hijri + Persian digits for fa; logical CSS; ≥ 44 px controls on phones. The
Goals nav entry already existed (P1-11).

`habits.goalId` stays `null`-only and the habit page keeps its related-goal placeholder: linking is
P4-03.

## Consequences

- Goals reuse every platform piece (guard, CSRF, envelope, export registry, scheduler) — no new
  dependency, no new platform code.
- The composite `SET NULL (category_id)` FK lives only in SQL: `prisma migrate dev` would want to
  drop it if run against a changed schema; reviewers must keep it when generating later migrations.
- Interim choices for the owner are ROADMAP decision #29.
