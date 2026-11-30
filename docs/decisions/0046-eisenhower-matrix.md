# ADR-0046: Eisenhower matrix — explicit urgent / important flags on tasks

- **Status:** Accepted (P4-08)
- **Date:** 2026-11-30

## Context

Backlog P4-08 (#48). PRD §3.4 lists the Eisenhower Matrix among the planning features and asks
that the system "help users distinguish important work from urgent work". The issue's scope:
matrix UI and classification fields; acceptance: tasks can be classified and moved between
quadrants; tests: component tests. Tasks (ADR-0040) already carry a priority (low–critical) and a
local due date. The task views (ADR-0043) established accessible drag-and-drop without a dependency
(pointer, keyboard with live region, "Move to…" menu, optimistic `expectedVersion` writes).
Recurrence (ADR-0044) copies a task's fields to its next occurrence. The planner (ADR-0045) owns
time blocking.

## Decision

### 1. Two explicit, nullable flags

`tasks.urgent` and `tasks.important` are nullable booleans (migration
`20261206090000_task_eisenhower`, additive). A CHECK (`tasks_eisenhower_check`) keeps a task
classified on both axes or on neither: both `NULL` = **unclassified** (the tray). Existing tasks
stay unclassified. Reads carry both flags and the derived `quadrant` (`do_first` = urgent +
important, `schedule` = important only, `delegate` = urgent only, `eliminate` = neither, or `null`),
computed by the shared pure `taskQuadrantOf` and never stored.

- **Two flags rather than one `quadrant` enum:** the two questions are the matrix's axes, a toggle
  answers each, and a filter or future report can ask "everything urgent" directly. The derived
  `quadrant` gives clients the single value for free.
- **Both or neither:** half a classification has no quadrant to show. The API checks the task
  **after** the edit (create, and PATCH merged with the stored task): on an unclassified task,
  `{urgent: true}` alone is refused (400); on a classified task one flag alone moves it.
- **No index:** the matrix reads the user's active list (≤ 500 rows, already served by
  `(user_id, archived_at, deleted_at)`), and the filter is a predicate in the same query.

### 2. Urgency is explicit, never derived from the due date

The user sets both flags. A due date on or before today + 2 days (overdue included) on an open,
not-yet-urgent task shows a **"Due soon — urgent?"** hint on the card and in the dialog. It is
**shown, never applied**: deriving urgency would move tasks between quadrants overnight without
the user doing anything, and a deadline is not the only kind of urgency. The window is
`TASK_URGENCY_HINT_DAYS` (2) in `@habit/shared-types`.

### 3. Importance is independent of priority

Priority (ADR-0040) stays exactly as it is: a sort key and a badge. The two answer different
questions — priority ranks work within whatever the user is looking at; importance places it on the
matrix — so neither is computed from the other and moving a task never changes its priority. In
the matrix, cards inside a quadrant keep the list's sort (priority by default), so priority orders
each quadrant.

### 4. API

- `urgent` / `important` on `POST /tasks` (default `null`) and `PATCH /tasks/{id}`; the `Task`
  schema gains `urgent`, `important`, `quadrant`. No new route, component, path or error code.
- **Moving = PATCH** with both flags and `expectedVersion` (409 `VERSION_CONFLICT` when stale; a
  move to the same quadrant is a no-op that never conflicts). Archived tasks are read-only (409
  `TASK_ARCHIVED`), as for every other field.
- **Filter:** `GET /tasks?quadrant=do_first|schedule|delegate|eliminate|unclassified`.
- **Recurrence:** the next occurrence copies the classification (as it copies priority, ADR-0044).
  A task that repeats is usually the same kind of work each time; the user can move one occurrence
  without touching the series.
- Owner scoping is unchanged (cross-user 404); the export (section `tasks`) carries the flags and
  quadrant with each task. Subtasks may carry flags through the API, but the matrix shows top-level
  tasks only and the web sends `null` for them (they live in their parent's dialog, ADR-0043).

### 5. Web: a fourth view on `/{locale}/tasks`

`/{locale}/tasks?view=matrix`, beside List, Calendar and Board, rather than the `/planner/matrix`
sub-route ARCHITECTURE §7 sketched: the matrix works on tasks with the task filters, sort, dialog
and menus, and ADR-0043 already put task views in `?view=` (ADR-0045 did the same for the planner).

- **Layout:** a 2×2 CSS grid — columns Urgent / Not urgent, rows Important / Not important, with
  the axis words printed — then an "Unclassified" tray. Each section has a heading with its name
  and count and a line in words ("Urgent and important"), plus an icon; colour (a start border on
  Do first and Schedule) is never the only cue. The grid follows reading order, so in fa the urgent
  column sits on the right. Only open tasks (to do, in progress) are placed; a line says how many
  completed or cancelled tasks are left out.
- **Moving:** the board's drag/keyboard code is now the shared hook
  `components/tasks/use-card-move.ts`, used by both views. Pointer: drag the card's grip (native
  pointer events with capture). Keyboard: Space/Enter picks up, arrows move between quadrants
  (**mirrored in RTL**), Down from the bottom row reaches the tray and Up from the tray returns to
  Delegate, Home = Do first, End = the tray, Space/Enter drops, Escape cancels; every step is
  announced in a polite live region and focus returns to the card's grip in its new section.
  Touch / everyone: the card menu's "Move to" lists the other quadrants and the tray. Writes are
  optimistic (`useClassifyTask`) with rollback and a toast on error (409 included).
- **Dialog:** an "Eisenhower matrix" group — "Place on the matrix", then Urgent and Important
  checkboxes and the resulting quadrant in words; the due-soon hint; clearing "Place on the matrix"
  sends the task back to the tray.
- **Phones (below `md`):** one section at a time behind five tabs (as the board; the four
  quadrants in one row and the tray below, so no name is clipped at 360 px), no drag handles,
  44 px targets. The view switcher shows icons only below `sm` (labels stay as accessible names)
  so four views and "New task" fit at 360 px.

## Consequences

- One additive migration, no new route, dependency or error code. Owner questions are ROADMAP
  decision #36.
- Not here: automatic urgency, "delegate to" a person (Phase 11 accountability), a per-quadrant
  manual order, matrix-based recommendations (Smart Planning), weekly-review use of the matrix
  (P4-09).
- Tests: `packages/shared-validation/src/tasks.test.ts` (flags, filter, hint),
  `apps/api/src/modules/tasks/tasks.test.ts` (mapping, filter `where`),
  `apps/api/test/task-eisenhower.int.test.ts` (PostgreSQL: create / move / clear, both-or-neither,
  filter, recurrence copy, cross-user 404, CHECK, export),
  `apps/web/components/tasks/task-matrix.test.tsx` (keyboard en/fa, focus return, menu, 409
  rollback, tabs, dialog toggles), `apps/web/e2e/browser/task-matrix.spec.ts` (en, fa, 360 px).
