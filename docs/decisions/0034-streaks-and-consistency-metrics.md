# ADR-0034: Streaks and consistency metrics — pure engine function over statuses, bounded history

- **Status:** Accepted (P3-05)
- **Date:** 2026-11-28

## Context

Backlog P3-05 (#35): "Current/longest/historical streaks, completion rate, weekly/monthly
consistency with grace days and paused periods"; scope "pure calculation functions over
occurrences; consistent definitions documented in docs"; acceptance "metrics match documented
definitions on fixture datasets"; testing "property-based + golden fixture tests". PRD §3.1
(Streaks and Consistency) lists current, longest and historical streaks, completion rate, weekly and
monthly consistency, optional grace-day logic and paused-period handling, and requires streak
calculation to be "deterministic and thoroughly tested"; the weekly matrix and the habit detail page
show per-habit streaks and completion percentage; PRD §3.7 puts the same numbers on the dashboard.
AGENTS.md: numbers shown to users come from deterministic backend code.

Already decided: statuses are computed, never stored (ADR-0028); the schedule engine is a pure
package with weeks by week start and Gregorian / Solar Hijri months (ADR-0029); each version
snapshots its week start and calendar (ADR-0030); `computeStatuses` judges each day and each
"N times per period" period, grace days keep a day Due, skips excuse days and re-prorate period
targets, "at most" habits need an explicit check-in, "today" is the profile time zone's, status
reads are ≤ 366 days (ADR-0031) — and ADR-0031 proposed that "an open day neither extends nor breaks
a streak" and that frequency habits be counted per period.

## Decision

### 1. One pure function: `computeMetrics` in `@habit/habit-engine`

`computeMetrics({ habitType, startsOn, endsOn, archivedOn, versions, pauses, records, today, range,
weekStart, calendar })` (`packages/habit-engine/src/metrics.ts`) returns `{ today, unit, from, to,
history, currentStreak, longestStreak, streaks, completion, weekly, monthly }`. It calls
`computeStatuses` and never re-implements a status rule, so streaks can never disagree with the
statuses the matrix shows. No clock, no I/O, no dependency; the web app (offline mode, Phase 8) can
run the same function. `metricsRecordRanges(input)` tells callers which records to load (one or two
spans; see §3).

### 2. Definitions (full text and worked examples: [`docs/metrics.md`](../metrics.md))

- **Unit:** day habits count scheduled days, frequency habits count calendar periods; a period
  split by a version change is one unit (parts judged by P3-04, merged: missed > open > met >
  not required). `unit` is in the response.
- **Outcomes:** Completed / `met` → completed; Missed / `missed` → missed; Due (today or within
  grace) / `in_progress` → open; Skipped / `not_required` → excused; Paused and Not scheduled are
  not units. Open and excused units and paused/unscheduled days are **transparent**: they neither
  break nor extend a streak (adopts ADR-0031's proposal).
- **Streak** = maximal run of completed units without a missed one between them; **length** =
  completed units (not calendar days); **current** = the last run if nothing missed follows it up
  to today; **longest** = longest run, most recent on a tie; **historical** = runs overlapping the
  window.
- **Completion rate** = `completed ÷ (completed + missed)` in occurrences (a period contributes its
  target after skips, `min(done, target)` of it completed); `null` when nothing was judged.
- **Weekly / monthly consistency** = the same summary per calendar week (user's week start) and
  month (user's calendar, Solar Hijri for Solar Hijri users); each unit is attributed to one date
  (a day to itself, a period to its last covered day or today while running), so buckets partition
  the window exactly.
- Days after today never count. Archived/ended habits are frozen as of their last tracked day.

### 3. Bounded history

Current and longest streaks must not depend on the requested window, but reading a habit's whole
history on every request is unbounded (a habit may start in 2000). Decision: streaks look back at
most **1,830 days (5 × 366) from today** (`METRICS_LIMITS.historyMaxDays`); `history.complete`
tells whether that reached the habit's start, and a run cut by the bound is marked `truncated`.
The service reads only the records of `metricsRecordRanges` — the history and the window (≤ 366
days, the status limit), each widened to whole frequency periods, merged when they overlap — with
three columns, through the `(habit_id, local_date)` unique index: at most a few thousand narrow
rows and a linear engine pass (milliseconds) per request. No cache and no stored streaks.

### 4. Route

`GET /api/v1/habits/{habitId}/metrics?from&to` (`HabitMetricsController`, tag "Habit metrics",
operation `getHabitMetrics`): global `AuthGuard` (session; no CSRF for a GET), rate-limit class
`default`, zod-validated id and query (`habitMetricsQuerySchema` in `@habit/shared-validation`:
both dates or neither, ≤ 366 days, within 2000–2099; neither = the last 365 days up to today),
owner-scoped (another user's, a deleted or a missing habit → 404 `NOT_FOUND`), archived habits
readable, error envelope, OpenAPI components `HabitMetrics`, `HabitStreak`, `HabitStreakRun`,
`HabitCompletionSummary`, `HabitConsistencyBucket`. No new error code. Response types live in
`@habit/shared-types` (`HabitMetrics`, …) and are asserted equal to the engine's and the OpenAPI
schemas'. `loadHabitFacts` (versions, pauses + vacations, archive day) is shared with the check-in
service.

### 5. Tests

Golden datasets (`packages/habit-engine/src/test-support/fixtures/metrics/*.json`, 22 cases with
hand-worked expectations: every habit type, grace days, pauses and open vacations, skips, version
and target changes mid-streak, split and re-prorated frequency periods, Solar Hijri months, Tehran
vs Los Angeles "today", archive, future start, history bound); seeded property tests (longest ≥
current, rates in [0, 1], runs ordered/disjoint/non-empty, series add up, window independence,
record ranges suffice, adding a completion never shortens the longest streak, pausing a block
equals dropping its days — against a reference model); API contract tests; integration tests on
PostgreSQL + Redis (stored records, vacations, time zones, Solar Hijri, bounded history, default
window, archived/deleted/cross-user, HTTP auth/validation/404).

## Alternatives considered

- **Streak length in calendar days** — rewards nothing on unscheduled days and makes a Mon/Wed/Fri
  habit's streak depend on weekends; counting completed occurrences matches "N in a row".
- **Open (Due-within-grace) days break the current streak** — would show 0 every morning until
  the day is done; ADR-0031 proposed transparency.
- **Skips break or extend streaks** — a skip is an explicit excuse (ADR-0031); breaking would make
  skipping pointless, extending would let skips manufacture streaks.
- **Frequency habits per day** (each done day = +1) — ignores the target; ADR-0031 judges them per
  period.
- **Each version part of a split period is its own unit** — a schedule change would add a unit to
  the streak.
- **Rate = met periods ÷ judged periods for frequency habits** — coarser (2 of 3 = 0); the
  occurrence rate keeps day and period habits on one scale. Period counts can be added later.
- **Unbounded history / stored or cached streaks** — unbounded reads, or a second source of truth
  that every check-in, schedule correction and pause must invalidate (ADR-0028 keeps statuses
  derived). A materialised streak can come later behind the same function if measurements demand.
- **Aggregated `GET /habits/metrics` for all active habits** — useful for the matrix (P3-07) but
  N × the history read with no habit limit yet (ROADMAP #22 item 7); deferred, see open decisions.
- **Series bucketed by each version's week start / calendar** — buckets would not line up across a
  preference change; the series uses the current preferences, periods keep their own (ADR-0030).

## Open decisions (interim choices, reversible; for the owner)

1. Streaks count completed **occurrences** (days or periods); open, skipped, paused and unscheduled
   are transparent.
2. "At most" habits keep needing an explicit check-in (ROADMAP #21 item 2); exceeding the limit
   breaks the current streak at once, even today.
3. Frequency rate counts occurrences up to each period's target (no carry-over between periods).
4. History bound **1,830 days**; longer streaks are reported as `truncated`.
5. Series use the user's **current** week start and calendar.
6. Default window without `from`/`to`: the last **365 days**.
7. No aggregated metrics endpoint yet (P3-07 may need one for the matrix).

## Consequences

- P3-07 (weekly matrix, habit detail) reads `GET …/metrics` for per-habit streak and completion
  percentage; the dashboard (Phase 6) reuses `computeMetrics`; Phase 8 can run it offline.
- Any change to a status rule changes metrics automatically (one source); any change to a metric
  definition must update `docs/metrics.md`, the golden datasets and this ADR together.
