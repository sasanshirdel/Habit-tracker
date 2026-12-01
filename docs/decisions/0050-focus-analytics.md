# ADR-0050: Focus analytics — pure aggregation of settled focus blocks, split by local hour

- **Status:** Accepted (P5-02)
- **Date:** 2026-12-01

## Context

Backlog P5-02 (#52). PRD §3.5 asks the focus feature to track total focus time, number of
sessions, average session duration, daily and weekly trends, and planned versus completed
sessions; the issue's scope is "deterministic aggregation queries and charts", acceptance "metrics
match fixtures", with unit tests. P5-01 (ADR-0049, ROADMAP #39) fixed the data: one
`focus_sessions` row per segment with server timestamps and `actual_seconds` written once (capped
at the plan); a block that runs out unwatched is completed at its natural end and credited exactly
its plan; a segment paused 12 hours is abandoned; abandoned blocks are not counted in totals; a
Pomodoro cycle is a local day; the active row is settled lazily on read. AGENTS.md: numbers shown
to users come from deterministic backend code. Phase 6 will add a general metrics engine and
snapshots; this item must not pre-empt it.

## Decision

### 1. A pure `focusAnalytics` in `@habit/habit-engine`

`focus-analytics.ts` — no I/O, no clock. Input: focus segments (`id`, `kind`, `status`,
`startedAt`/`endedAt` epoch ms, `plannedMinutes`, `actualSeconds`, `taskId`, `goalId`), a range of
local dates `from`..`to` (≤ 366 days), the profile IANA time zone, the week start, the daily
target in minutes and (optionally) the user's local today. Output: focus seconds; completed,
abandoned and started blocks; completion % (completed ÷ started, rounded); planned seconds
(blocks started in the range) and completed seconds (counted seconds of completed blocks started
in the range) — the PRD's "planned versus completed"; average completed block; daily average;
active days; a per-day series; weekly buckets by the user's week start (clipped to the range);
days meeting the daily target with the current and longest streak; the best day; focus seconds
by local hour 0–23; the top 5 linked tasks and goals by focus seconds; the totals of the
equal-length previous period and the change against it (%, rounded; `null` when it had none).

Rules:

- **Only focus blocks** count — breaks never. Active rows are ignored (the API settles first, so a
  block that ran out is already completed with its plan).
- **Focus time** = `actualSeconds` of **completed** blocks. Abandoned blocks count as started
  blocks (completion rate, planned minutes) but add no time (ROADMAP #39 (3)).
- **Splitting.** A block's counted seconds are spread over its wall-clock span `[startedAt,
endedAt]` in proportion to time, cut at **local hour boundaries** in the profile zone (so a
  block crossing midnight is split between the two local days, and the hour chart sees where the
  time fell; 30-minute zones such as Tehran and DST shifts are handled because the cuts are taken
  from the local wall clock). Integer seconds are allotted by cumulative flooring, so the pieces
  of a block add up to exactly its counted seconds. Pauses cannot be placed in time (only their
  total is stored), hence the proportional spread.
- **Block counts** go to the local date the block **started** on — like the timer's "today" and
  the history list (ADR-0049) — so counts never split.
- **Daily target**: the user's **current** setting. Target history is not stored, so changing the
  target re-judges past days. A day meets it when its focus time ≥ target × 60 s; target 0 = none.
  The current streak ends on `to`, or the day before while `to` is an unfinished today; streaks
  are counted inside the requested range only.
- Deterministic: the result does not depend on input order (sorted by start, then id; ties in the
  top lists by id). Fixture unit tests with exact numbers (a Tehran week with a midnight-crossing
  block, a block starting in the previous period, a paused block, a break, an abandoned block, an
  active one) and seeded property tests (days, hours and weeks each sum to the total; order
  invariance; splitting a range loses nothing; breaks and abandoned time never count).

### 2. API: `GET /api/v1/focus/analytics`

`range=7d|30d|90d` (default `7d`, ending today in the profile zone) or `range=custom&from&to`
(local dates, `from` ≤ `to`, ≤ 366 days; `from`/`to` with a preset is refused). Signed in, owner
scoped, no new error codes (400 `VALIDATION_FAILED`). It takes the per-user focus lock and
**settles the active segment first** with the existing `settle` (ROADMAP #39: "close it out
first"), reads the focus rows of the range and the previous period in one query
(`started_at < end AND ended_at ≥ start of the previous period`), runs `focusAnalytics` and adds
the titles of the top tasks and goals (`null` once purged). No migration, no snapshot table, no
cache: a year of blocks is a few thousand rows. OpenAPI component `FocusAnalytics`.

### 3. Web: `/{locale}/focus?view=analytics`

The Focus page gets two views behind links (`Timer` / `Analytics`, `aria-current`), so each view
has its own URL and no new nav item. The analytics view: a range switcher (7 / 30 / 90 days,
custom with two date fields), KPI tiles, focus per day as bars with the daily target as a dashed
line (per week above 92 days, where a bar per day would be under a pixel), the hour-of-day
distribution and the top tasks and goals. Charts are plain SVG as the habit trends (ADR-0037) —
no chart dependency — with a text summary in `<desc>` and a data table behind "Show as a table";
time runs in the reading direction (mirrored in RTL); dates use the profile calendar (Solar Hijri
for fa) and numbers the locale's digits; 44 px targets; an empty state links back to the timer.

## Consequences

- Every number on the page comes from the server and is reproducible from the rows.
- The timer's "today" counts a block on its start day while the analytics split it at midnight; a
  block crossing midnight shows in full under today on the timer and partly under yesterday in the
  analytics. Accepted: the timer's today is about the cycle, the analytics about where time fell.
- Changing the daily target changes past "on target" days.
- Phase 6 can reuse `focusAnalytics` inside its metrics engine or replace it with snapshots; the
  response shape is versionless and additive.

## Alternatives considered

- **SQL aggregation** (`GROUP BY` local date in Postgres): cannot split blocks across local days
  or hours without re-implementing the zone logic in SQL; the engine is testable without a DB.
- **Attribute a whole block to its start day / start hour**: simpler, but a block across midnight
  would inflate one day and the hour chart would show only start times.
- **Store a target history** (a migration) so past days keep the target they had: deferred — no
  history exists yet; recorded as an owner decision.
- **A charting library** (Recharts): a new dependency for three simple charts; the repo already
  draws accessible SVG charts by hand.
- **A `/focus/analytics` route** instead of `?view=`: the same page with two views keeps the
  existing Focus section and matches `/tasks?view=` and `/planner?view=`.
