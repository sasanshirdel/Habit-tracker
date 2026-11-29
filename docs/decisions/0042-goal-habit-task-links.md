# ADR-0042: Goal ↔ habit ↔ task links

- **Status:** Accepted (P4-03)
- **Date:** 2026-12-03

## Context

Backlog P4-03 (#43). PRD §3.2 lists "Habit connections" and "Task connections" for goals, and
§3.3 lists "Goal relationships" and "Habit relationships" for tasks. The issue asks for the
relationship tables and constraints, linking in the UI, links visible both ways, defined deleting
rules, integration tests, and that a user can never link another user's entities.

Goals (ADR-0039, ADR-0041), tasks (ADR-0040) and habits (ADR-0028, ADR-0032) exist. Habit bodies
have accepted `goalId: null` only since P3-06, waiting for this item (ADR-0032 §2). The habit
detail page (ADR-0037) shows a placeholder for "related goal".

## Decision

### 1. One goal per habit and per top-level task: a column, not a join table

Migration `20261203090000_goal_links` (additive) adds nullable `goal_id` to `habits` and to
`tasks`, an index `(goal_id, user_id)` on each, and a composite foreign key
`(goal_id, user_id) → goals(id, user_id)` (goals already have `UNIQUE (id, user_id)`). The
composite key makes a cross-user link impossible in the database itself, past any application
bug. A CHECK `goal_id IS NULL OR parent_id IS NULL` keeps subtasks without a goal.

The PRD names connections, not many-to-many ones; the habit detail page has one "related goal";
one goal per item keeps the goal page's counts unambiguous. Many-to-many can be added later as a
join table without breaking the API (`goalId` would stay the primary goal). Task ↔ habit links
(PRD §3.3 "Habit relationships") are **not** part of this item: no screen needs them yet, and
they would be a join table with its own rules — left for the task views (P4-06) or planning.

### 2. Deleting and archiving rules

| Event                                         | Effect on links                                                                                              |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Goal archived                                 | Links kept and listed; the goal is read-only: **new** links → 409 `GOAL_ARCHIVED`; unlinking stays allowed.  |
| Goal soft-deleted (restorable 30 days)        | Links kept; the goal page and `/links` answer 404; habits/tasks show the goal as `deleted`; new links → 404. |
| Goal undeleted                                | Links are back as they were.                                                                                 |
| Goal purged (after 30 days) or account erased | `ON DELETE SET NULL (goal_id)`: only `goal_id` is cleared, the habit or task stays, unlinked.                |
| Habit or task archived                        | Link kept; listed on the goal page after the active ones, flagged archived; archived tasks leave the count.  |
| Habit or task soft-deleted                    | Link kept but hidden from the goal page until undeleted; purged with the habit or task.                      |
| Subtask                                       | Never carries a goal (400 / CHECK); it counts through its parent (the parent row shows subtask counts).      |

The `SET NULL` column list is SQL-only: `schema.prisma` declares both relations as
`onDelete: SetNull`, the same action, so `prisma migrate diff` shows no drift and `prisma validate`
warns about the required `user_id` (expected, as for categories in ADR-0039/0040).

### 3. Linking is an edit of the habit or task

- `POST /habits`, `PATCH /habits/{habitId}`, `POST /tasks` and `PATCH /tasks/{taskId}` accept
  `goalId` (a uuid or `null` to unlink). Habit templates (`POST /habits/from-templates`) pass it
  through. The habit's or task's `version` and `expectedVersion` apply; the goal's version is not
  bumped (the goal itself did not change). Linking the goal already linked is a no-op.
- The check `assertLinkableGoal` (in the habits module, used by tasks too, so `habits` never
  imports `goals`) reads the goal `FOR SHARE` inside the write's transaction: a missing, deleted or
  another user's goal → 404 `NOT_FOUND` ("Goal not found.", identical in all three cases); an
  archived goal → 409 `GOAL_ARCHIVED`. The share lock makes a concurrent archive wait, so no link
  is written onto a goal that was archived meanwhile.
- `GET /habits?goalId=` and `GET /tasks?goalId=` filter by a goal id or `none` (the link pickers).
- Habit and task reads carry `goalId` and `goal: { id, title, status, state }` with
  `state` = `active | archived | deleted`. The data export carries `goalId` only.

### 4. The goal page reads `GET /goals/{goalId}/links`

One owner-scoped read (`GoalLinksService`): linked habits (not deleted; active first, then the
user's habit order) and top-level tasks (not deleted; active first, then soonest due) with their
non-deleted subtask counts, each at most 500 (`truncated`), plus `taskCounts` = linked tasks that
are neither archived nor cancelled and how many of those are completed (computed by the API). An
archived goal answers too; a deleted or another user's goal → 404. Habit streaks and rates are not
included: the habit page has them, and computing them for every linked habit would multiply the
cost of the read (the weekly read, ADR-0035, is the bounded place for that).

### 5. Web

- Goal page: "Linked habits" and "Linked tasks" sections replace the "coming soon" note. Habits
  link to their page; tasks show status, due date, subtasks and a checkbox (optimistic) that sets
  `completed`/`todo`; the count and a progress bar come from `taskCounts`. "Link a habit/task"
  opens a picker of the user's items with no goal (`goalId=none`, tasks top-level only); an
  unlink button per row; a "New task for this goal" field creates a linked task (tasks have no
  screens until P4-06). Archived goals show the lists without controls.
- Habit dialog: a goal select (active goals; the linked goal keeps a stable option, labelled
  "archived or deleted" when not in the active list). Habit page: the related goal links to the
  goal, says when it is archived or deleted, and explains how to choose one when there is none.
- en + fa messages, logical CSS, 44 px targets, checked at 360 px in Playwright.

## Consequences

- Links are visible both ways and owner-scoped in the database; deleting rules are explicit.
- No new error code, no new dependency; one additive migration.
- A habit or task contributes to at most one goal (owner decision ROADMAP #32).
- Tests: `goal-links.int.test.ts` (session/CSRF, cross-user 404 on every link path and the links
  route, composite FK refusal, subtask rule, archive/delete/undelete/purge, filters, export,
  concurrent archive vs link), schema and component tests, Playwright `goal-links.spec.ts`.

## Alternatives considered

- **Join tables `goal_habits` / `goal_tasks` (many-to-many).** More flexible but every count and
  the habit page's single "related goal" become ambiguous; can be added later.
- **Unlink on goal archive or soft delete.** Loses the user's structure on a reversible action;
  rejected — links follow the goal's own restore window.
- **Bump the goal's version on link changes.** Would make every habit edit conflict with goal
  edits for no benefit; the goal row does not change.
