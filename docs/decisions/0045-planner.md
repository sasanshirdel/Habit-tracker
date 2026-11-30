# ADR-0045: Daily / weekly planner — time blocks, available hours, conflicts

- **Status:** Accepted (P4-07)
- **Date:** 2026-11-30

## Context

Backlog P4-07 (#47). PRD §3.4 asks for daily and weekly planning, time blocking, drag-and-drop
scheduling, task scheduling, estimated duration, available-time awareness, buffer time and
schedule conflict detection. The issue's scope: a PlannerBlock model, conflict detection logic,
day/week views; acceptance: users can plan their day and week and conflicts are flagged; tests:
unit tests of the conflict logic plus end-to-end. Tasks (ADR-0040) carry local due dates and whole
minute estimates; the task views (ADR-0043) established accessible drag-and-drop without a
dependency; the habit engine (ADR-0029) holds the pure date logic and a seeded property-test
generator. The Eisenhower matrix (P4-08) and reviews (P4-09) are separate issues; smart
recommendations (§3.4 "Smart Planning") are not in this scope.

## Decision

### 1. Blocks on local dates, minutes since local midnight

`planner_blocks` (migration `20261205090000_planner`, additive): `user_id` (FK → users, cascade),
`date` (local date in the profile time zone), `start_minute` 0..1439 and `end_minute` up to 1440,
`kind` (`task` / `focus` / `break` / `event`, enum `planner_block_kind`), an optional `task_id`,
`title` (1..200), `notes` (≤ 2000), `buffer_before_minutes` / `buffer_after_minutes` (0..240),
`version`. CHECKs: `end > start`, `end ≤ 1440`, buffers in range, **only task blocks link a task**.

- **No block crosses midnight.** A late block ends at 24:00 and the user adds the rest the next
  day. Crossing would make a block belong to two dates (two columns, two days' capacity) for a rare
  case; refusing it keeps every block in one day's arithmetic.
- **Minutes, not timestamps.** A plan is wall-clock time on a local date, like habit occurrences
  (ADR-0029): DST or a time-zone change never moves a block, and no instant is stored.
- **Task link:** composite FK `(task_id, user_id) → tasks(id, user_id)` `ON DELETE SET NULL
(task_id)` (SQL only; Prisma declares the relation `onDelete: SetNull, onUpdate: NoAction`, so
  `prisma migrate diff` is empty). A task block keeps the task's title from when it was planned:
  when the daily purge erases a deleted task, the block stays, unlinked, still readable. While the
  task is archived or deleted-but-restorable the block answers `task.state` `archived` / `deleted`
  (shown in words); such a task cannot get **new** blocks (`409 TASK_ARCHIVED`, `404`). Any task
  (subtasks included) may be planned; a task may have several blocks.
- **Caps:** at most 50 blocks per date (`409 CONFLICT`, `reason: block_limit`), counted under a
  transaction-scoped advisory lock per user and date.
- **Export:** a `planner` section (blocks without the task copy, and the hours). Account deletion
  needs nothing: both tables cascade from `users`.

### 2. API

`GET /planner?from&to` (inclusive, at most 14 days) answers the days (available / planned / free
minutes, over-capacity flag), the blocks with their task, the hours and the conflicts, plus
`today` and the profile time zone. `POST /planner/blocks`; `PATCH /planner/blocks/{id}` is the
**move** (date, start, end), the resize and the edit in one route — a move is just an edit of the
times, so a separate endpoint would duplicate validation and versioning; `DELETE` with
`?expectedVersion=`. Writes take `expectedVersion` (409 `VERSION_CONFLICT`, except a write that
changes nothing). `GET` / `PUT /planner/availability`. Every route answers 404 for another user's
block or task. No new error code: `VERSION_CONFLICT`, `TASK_ARCHIVED`, `CONFLICT`, `NOT_FOUND`,
`VALIDATION_FAILED` already exist (en/fa messages present).

### 3. Available hours

`planner_availability`: one row per user and ISO weekday, a single window (`start_minute`,
`end_minute`) or both null (not available). No rows = the **default, 09:00–17:00 every day**
(`isDefault: true`); saving writes all seven. One window per weekday keeps the model and the form
small; a lunch break is a `break` block. Defaults do not guess a weekend from the locale (Iran's
Friday, elsewhere Saturday/Sunday): the form shows the defaults and the user switches days off.

### 4. Conflicts: pure, flagged, never refused

`analyzePlanner` in `@habit/habit-engine` (`planner.ts`; no I/O, no clock — the web and the API
share it) answers per-day summaries and conflicts, sorted by date, kind and blocks:

- `overlap` — two blocks of a day whose times intersect (touching is fine);
- `buffer_overlap` — times apart, but a block's buffer runs into another block or its buffer
  (buffers reserve `[start − before, end + after)`, clamped to the day);
- `outside_availability` — a block not inside the day's window, or on a day off;
- `over_capacity` — a day whose planned minutes (durations **plus buffers**) exceed its available
  minutes;
- `past_due` — a block of an open (todo / in progress, not archived or deleted) task on a date
  after the task's due date.

The API saves every well-formed block and returns the conflicts beside it: a plan is the user's
intention, and refusing an overlap would block legitimate double-booking (a call during a
commute). Unit tests and seeded property tests (300 seeds) check it against a minute-by-minute
oracle, order independence and `firstFreeStart`.

### 5. Web `/{locale}/planner`

- **Views:** Week (7 days from the user's week start) and Day, as `?view=week|day&date=` on the
  one `/planner` route (`router.replace`) — not the `/planner/day` and `/planner/week` sub-routes
  ARCHITECTURE §7 sketched: one page keeps one data load and the selected date when switching.
  Phones (below `md`) always show the day view; the toggle is hidden there.
- **Grid:** quarter-hour snaps, 64 px per hour, 07:00–20:00 widened to the hours and blocks shown,
  unavailable time shaded _and_ stated in the day header (free / planned minutes, "Not available",
  "Over capacity" in words). Blocks are at least 44 px tall so their controls keep a 44 px target;
  overlapping blocks get side-by-side lanes. Days flow right to left in fa (CSS grid); headings in
  the user's calendar (Solar Hijri, Persian digits) and times in Persian digits.
- **Scheduling:** an "Unscheduled tasks" tray (open top-level tasks without a block in the week).
  Pointer: drag a tray task onto a day, a block's grip to move it (another day in the week view),
  its lower edge to resize — native pointer events with capture, as ADR-0043, no library.
  Keyboard: the grip is a button; Space/Enter picks up (a task lands on the first free slot of
  today or the first day shown), Up/Down move by 15 minutes, Left/Right by a day in the week view
  (**mirrored in RTL**), Space/Enter drops, Escape or leaving cancels; a polite live region
  announces each step with the day and times; focus returns to the block's grip after the drop
  (also for a new block). In the day view Left/Right announce that day moves need the week view
  (the carried block must stay on screen to keep focus). Touch / everyone: "Schedule…" on each tray
  task and the block's edit dialog (date, start, end, kind, buffers, notes, delete) — the
  "Move to…" path. Moves are optimistic with rollback on error (409 toast).
- **Conflicts** are listed above the grid in words ("Mon, Jan 7 — Overlap: Deep work, Call") and
  each block carries text badges, never colour alone.

## Consequences

- One additive migration, a new `planner` API module and export section, no new dependency, no
  new error code. Owner questions are ROADMAP decision #35.
- Not here: recommendations ("Smart Planning"), external calendar events, recurring blocks,
  blocks across midnight, several windows per day, planned-versus-actual (reviews, P4-09).
- Tests: `planner.test.ts` / `planner.property.test.ts` (engine), `planner.test.ts` (API
  schemas), `test/planner.int.test.ts` (PostgreSQL), `components/planner/planner.test.tsx`
  (keyboard en/fa, 409 rollback, dialog), `e2e/browser/planner.spec.ts` (en, fa, 360 px).
