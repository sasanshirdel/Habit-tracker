# ADR-0047: Daily and weekly reviews — planned versus actual, frozen at completion

- **Status:** Accepted (P4-09)
- **Date:** 2026-11-30

## Context

Backlog P4-09 (#49). PRD §3.4 lists a daily review, a weekly review and "planned versus actual
performance" among the planning features; PRD §AI says numerical metrics are "calculated by
deterministic backend logic, not invented or estimated by the LLM". The issue's scope: review
records and deterministic planned-vs-actual metrics; acceptance: the review flow completes and
stores results; tests: unit tests for the metrics. The planner (ADR-0045) stores time blocks on
the owner's local dates with an optional task link, and available hours per weekday; tasks
(ADR-0040) carry a status, `completedAt`, estimated and actual minutes and a local due date. The
richer weekly/monthly reviews with insights belong to Phase 6.

## Decision

### 1. Periods

A review covers one **period**: a local date (`daily`) or the 7 dates of the week containing a
date, starting on the user's week start (`weekly`; `saturday` | `sunday` | `monday`, ADR-0024).
Dates are local to the profile time zone. `reviewPeriod(kind, date, weekStart)` in
`@habit/habit-engine` answers it. A review is stored with its `period_start` and `period_end`; if
the week start changes later, an existing weekly review keeps its stored dates.

### 2. Metrics: a pure function

`reviewMetrics({ period, today, blocks, tasks, availability })` in `@habit/habit-engine` (no I/O,
no clock, deterministic, order-independent) answers:

- **Planned minutes** — block durations (`end − start`), buffers excluded, in total and by kind
  (task / focus / break / event), the block count, and the available minutes of the period's days.
- **Planned tasks** — the distinct tasks linked by a block of the period (a task with three blocks
  counts once). A planned task is **done** when it is `completed` with a completion date on or
  before the period's last date (finishing early still meets the plan); otherwise **not done**
  (open, cancelled, purged, or completed after the period). Completion rate = done ÷ planned as a
  whole percent rounded down, `null` when nothing was planned; block minutes of done / not done.
- **Completed in the period** — tasks whose completion date is within the period, split into
  planned (a block of the period links them) and **unplanned**.
- **Estimate vs actual** — over tasks completed in the period that carry both an estimate and an
  actual time: the count, both sums and `actual − estimated`.
- **Overdue** — open (todo / in progress) tasks with a due date before the **reference date**: the
  day after the period, or today when that is earlier.
- **Conflicts** — what `analyzePlanner` (ADR-0045) flags for the period's dates, in total and by
  kind.
- **Days** — per date: planned minutes, blocks, tasks completed.

**Completion date and the time zone.** A task's completion date is the local date of its
`completedAt` instant in the **profile time zone** at the time the metrics are computed (the API
converts with `localDateAt`); a task that is no longer `completed` has none. The API loads every
task a block of the period links, top-level tasks completed within a day either side of the
period (any zone is within ±14 h of UTC), filtered by that local date, and open top-level tasks
with a due date before the reference date. Deleted tasks are left out; an archived task keeps its
completion but is never overdue. Subtasks count only when a block links them.

Tested by unit tests and seeded property tests (determinism and order independence, totals that
add up, and an oracle for completions, overdue and planned tasks) — no new dependency (ADR-0029).

**Habit check-ins are deferred:** the habit engine's status computation needs schedule versions,
pauses and check-ins per habit; folding it in would roughly double the review's reads for a
number the habit pages already show. Phase 6 analytics will add habit consistency to reviews.

### 3. Model

One additive table, `reviews` (migration `20261207090000_reviews`, two new enums): direct
`user_id` FK (cascade), `kind` daily | weekly, `period_start`/`period_end` (CHECK: equal for
daily, +6 days for weekly), unique `(user_id, kind, period_start)`, `status` draft | completed,
`completed_at`, `metrics` JSONB, four answers (`went_well`, `went_badly`, `lessons`, `next_focus`,
≤ 2000 characters each, CHECK), optional `rating` 1–5 (CHECK) and `version`. A CHECK ties the
status to its columns: a draft has no `completed_at` and no metrics; a completed review has both.

### 4. Frozen at completion

A draft shows **live** metrics on every read. Completing writes the metrics snapshot into the row
(with `metricsVersion`, the snapshot's shape version, starting at 1) and never recomputes it, so a
review keeps saying what the user saw when they closed it, even if tasks change later. The
preview of the same period stays live beside it.

### 5. API

`GET /reviews/preview?kind&date` (date defaults to today) answers the period, its live metrics and
the user's review of it, if any. `GET /reviews?kind&before&limit` lists newest period first
(`limit` ≤ 50, default 20; `before` = a period start; a page never splits one period start), drafts
without metrics. `GET /reviews/{id}`. `PUT /reviews` saves the review of the period containing
`date` — an upsert on `(user, kind, period start)` under an advisory lock, so two autosaving tabs
cannot create two rows; omitted answers keep their value; `expectedVersion` refuses a stale save
(`VERSION_CONFLICT`), and with no row it answers 404 (the review was deleted meanwhile).
`POST /reviews/{id}/complete` freezes the metrics (idempotent). `DELETE /reviews/{id}`. A period
that has not started yet answers 409 `CONFLICT` with `details.reason` `period_not_started`.
Another user's review answers 404 on every route. No new error code. Export section `reviews`.

**Answers stay editable after completion; there is no reopen.** Editing answers keeps the frozen
metrics; deleting the review is the way to start over with live numbers.

### 6. Web

`/{locale}/reviews?kind=daily|weekly&date=` — a guided stepper: 1) summary (every number in words;
the completion bar only repeats the text), 2) reflection (three questions and an optional 1–5
rating), 3) focus for the next period, 4) finish (answers recap, Complete, Delete with a second
confirmation). Answers autosave 0.8 s after typing stops and when a step is left, with
`expectedVersion`; after a conflict autosave stops and says to reload. Moving between steps focuses
the step heading. History below, ten at a time. Entry points: "Review today" / "Review this week"
on the planner (the link follows the planner's day or week). **No nav item:** the sections list is
PRD §2.3's (and the phone bar is full), so Reviews is reached from the planner. fa: RTL, Solar
Hijri dates and Persian digits; phones at 360 px: the stepper's four steps stay in one row, 44 px
targets.

## Consequences

- Planned-vs-actual numbers come only from deterministic backend code and are reproducible.
- A completed review is a stable record; live numbers are always one preview away.
- The `reviews` table and its JSONB snapshot are additive; rollback before real data depends on
  it is dropping the table and both enums.
- Phase 6 can add monthly reviews (a new kind), habit consistency and insights to the snapshot
  (a new `metricsVersion`).

## Alternatives considered

- **Recompute metrics on every read** — simpler, but a review would silently change as tasks
  change. Rejected for completed reviews; kept for drafts.
- **A reopen action** that drops the snapshot — deferred: delete and review again covers it.
- **Count a planned task as done only when completed within the period** — would mark work
  finished early as missed.
- **Count blocks instead of distinct tasks** — a task split into three blocks would weigh three
  times.
- **A Reviews nav section** — PRD §2.3 fixes the sections and the phone bar has no free slot.
