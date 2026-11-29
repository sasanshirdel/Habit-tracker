# ADR-0040: Tasks — model, subtasks, checklists, tags and API (backend)

- **Status:** Accepted (P4-04)
- **Date:** 2026-12-01

## Context

Backlog P4-04 (#44). PRD §3.3 "Task Management" asks for creating, editing, completing, archiving
and deleting tasks, with subtasks, checklists, due and start dates, priority levels, categories,
tags, recurring tasks, estimated and actual duration, notes, reminders, goal and habit
relationships, and search and filtering. It also lists the views (List, Calendar, Kanban) and the
statuses Todo, In Progress, Completed, Cancelled and Archived. PRD §6 names `Task`, `TaskSubtask`,
`TaskChecklistItem` and `TaskCategory`.

P4-04 covers the task model and its API only. Goal/habit links are P4-03, recurrence is P4-05,
and the views and UI are P4-06. Reminders come with notifications. P4-04 has no web code. The
conventions are those of habits (ADR-0032) and goals (ADR-0039).

## Decision

### 1. One module `src/modules/tasks`, four additive tables

- `tasks` holds the task fields:
  - `parent_id`: a subtask's parent.
  - `category_id`.
  - `title`: 1..200 characters.
  - `notes`: up to 5000 characters.
  - `status`: `todo | in_progress | completed | cancelled`, default `todo`.
  - `priority`: `low | medium | high | critical`, default `medium`, the same scale as goals.
  - `start_date` and `due_date`: local `date`s, both optional, due ≥ start.
  - `estimated_minutes`: 1..100,000.
  - `actual_minutes`: 0..100,000.
  - `completed_at`, set exactly while the task is `completed`.
  - `version`, `archived_at`, `deleted_at` and timestamps.
- `task_checklist_items`: `title` (1..200), `done` and `position`.
- `task_tags`: `name` (1..40) and `name_key` (the lower-cased name), with `UNIQUE (user_id, name_key)`.
- `task_tag_links`: the join between tasks and tags.

Children reference their task and tag through `(id, user_id)` composite keys. The database
therefore refuses a link, item or parent that belongs to another user. Every table also has its
own `user_id → users` foreign key and cascades from `users`, which the privacy test requires of
every user-owned table. Each rule is enforced twice: by a shared zod schema in `@habit/shared-validation`
(`TASK_LIMITS`, `taskRuleIssues`) and by a CHECK constraint. The migration only adds two enum
types and the four tables.

**Durations are whole minutes.** Tasks are planned in minutes, not seconds. Focus sessions
(Phase 5) may record seconds and roll them up.

### 2. Status is free; Archived is a lifecycle state

Any status may follow any other, and `completedAt` follows `completed` (pure `applyTaskStatus`, as
for goals). The PRD's fifth status, **Archived**, is the separate `archivedAt` state with archive
and restore actions. An archived task keeps its last status, so restoring it brings it back as it
was. This also matches goals and habits. Archived tasks are read-only and answer 409
`TASK_ARCHIVED` (new error code, en + fa) until they are restored. They can still be deleted.

### 3. Subtasks: one level, a task with a parent

A subtask is a task with `parent_id`: no separate `TaskSubtask` table. A subtask has every field
of a task (status, dates, tags, checklist), and every task route works on it.

- **Depth is one level:** the parent must be a top-level task (`400` on `parentId` otherwise).
- The parent is fixed after creation (no move yet).
- A task holds at most **100** subtasks (409 `CONFLICT` `subtask_limit`).

Archiving or deleting a parent does the same to its subtasks, stamped with the same instant.
Restoring or undeleting the parent brings back exactly the subtasks stamped with it. A subtask
archived or deleted on its own stays that way. A subtask cannot be restored while its parent is
archived (409 `CONFLICT` `parent_archived`), and cannot be undeleted while its parent is deleted
(`parent_deleted`). Erasing a parent erases its subtasks (FK cascade). Each task returns
`subtasks: { total, completed }` over its non-deleted subtasks. Completing a parent does not
complete its subtasks, and the reverse is not automatic either: the user decides.

### 4. Checklists: a separate ordered table, at most 100 items

Items are created with the task (`checklist`) or one at a time (`POST …/checklist`). They are
edited (title, done), removed for good, and reordered with `PUT …/checklist/order`. The reorder
must list every current item exactly once, otherwise it answers 409 `ORDER_MISMATCH`. Every
checklist write locks the task row, bumps the task's `version` and honours `expectedVersion`. A
write that changes nothing answers the task as it is. Over 100 items answers 409 `CONFLICT`
`checklist_limit`.

### 5. Tags: per-user, named on the task

- **Tags are named on the task.** `tags` on create and PATCH is a list of names: at most **50**
  per task, normalised like other labels, and duplicates collapse case-insensitively. A new name
  creates a tag (at most **500** per user, 409 `CONFLICT` `tag_limit`). An existing name is reused
  whatever its case.
- **PATCH replaces the set.** A change only in case is not a change.
- **`/task-tags` routes:** list (by name, with the count of non-deleted tasks), rename and delete.
  - A rename to a name another tag has answers 409 `TAG_NAME_TAKEN` (new error code, en + fa).
  - Delete removes the tag from every task and does not bump task versions.
  - Unused tags stay in the list until deleted.

Rejected: a lower-case expression index, because Prisma cannot declare it, so `migrate diff`
would report drift. `name_key` is stored instead.

### 6. Categories: the user's existing (habit) categories

The categories are those of goals (ADR-0039). `tasks.category_id` uses the composite key, with
`ON DELETE SET NULL (category_id)` written in SQL. `schema.prisma` declares the relation as
`onDelete: SetNull`, so there is no drift, and `prisma validate` gives the expected warning. The
PRD's `TaskCategory` is therefore not a separate table (owner decision #30).

### 7. API `/api/v1/tasks` and `/api/v1/task-tags`

| Route                                              | Purpose                               |
| -------------------------------------------------- | ------------------------------------- |
| `GET /tasks`                                       | List tasks (filters and sorts below). |
| `POST /tasks`                                      | Create a task.                        |
| `GET\|PATCH\|DELETE /tasks/{taskId}`               | Read, edit or delete a task.          |
| `POST /tasks/{taskId}/archive\|restore\|undelete`  | Change the lifecycle state.           |
| `POST /tasks/{taskId}/checklist`                   | Add a checklist item.                 |
| `PUT /tasks/{taskId}/checklist/order`              | Reorder the checklist.                |
| `PATCH\|DELETE /tasks/{taskId}/checklist/{itemId}` | Edit or remove an item.               |
| `GET /task-tags`                                   | List tags.                            |
| `PATCH\|DELETE /task-tags/{tagId}`                 | Rename or delete a tag.               |

`GET /tasks` takes:

- `state`: `active|archived|deleted`.
- Filters: `status`, `priority`, `categoryId`|`none`, `tagId`, `parentId`|`none`, `dueFrom` /
  `dueTo` (inclusive), and `q`. `q` matches titles case-insensitively, with LIKE wildcards
  escaped.
- `sort`: `priority|due_date|created`.

The list returns at most 500 tasks, with `truncated`, and no cursor pages, as for goals.
Conventions:

- Routes are owner-scoped: a missing, deleted or other user's task, item or tag answers 404
  (tested per route).
- Writes need CSRF and use rate-limit class `default`.
- `expectedVersion` (body on PATCH and checklist writes, query elsewhere) answers 409
  `VERSION_CONFLICT`. A no-op never conflicts.
- Every task write locks the row `FOR UPDATE`, and creating a subtask locks the parent.
- Soft delete is restorable for 30 days. After that, the daily worker job `tasks.deleted-purge`
  (23:35 UTC) erases the task.
- The task answer carries its tags and checklist, so one read shows the whole task.

### 8. Privacy, export, deletion

Tasks are a section `tasks` of the data export: every task (subtasks, archived and soft-deleted
ones included) with its checklist and tags, plus the tag list. Every table is erased with the
account by cascade. The privacy integration test enforces both.

## Consequences

- No new dependency and no new platform code. The web views (P4-06) consume this API as it is.
- Goal/habit links (P4-03) will add `goal_id`/habit join tables with composite keys to
  `tasks(id, user_id)`. Recurrence (P4-05) will add a rule table. Both changes are additive.
- The composite `SET NULL (category_id)` FK lives only in SQL, as for goals. Keep it when
  generating later migrations.
- Interim choices for the owner are ROADMAP decision #30.
